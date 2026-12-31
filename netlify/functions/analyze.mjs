import { Buffer } from "node:buffer";

export default async (request) => {
  if (request.method !== "POST") {
    return json({ error: "Use POST for this endpoint." }, 405);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "The request was not valid JSON." }, 400);
  }

  if (body?.keepAlive !== true || !["analyze", "plan"].includes(body.task)) return handle(request, body);

  // Netlify's network hangs up when nothing is sent for a while. A blank line every
  // two seconds keeps the connection open, and JSON ignores blank lines.
  // The status is already sent by then, so the real one goes inside as "status".
  const encoder = new TextEncoder();
  let timer;
  const stream = new ReadableStream({
    start(controller) {
      const send = (value) => { try { controller.enqueue(encoder.encode(value)); } catch { clearInterval(timer); } };
      send("\n");
      timer = setInterval(() => send("\n"), 2000);
      handle(request, body)
        .then(async (answer) => ({ ...(await answer.json()), status: answer.status }))
        .catch((error) => {
          console.error("Analysis step failed:", error);
          return { error: "Something went wrong. Please try again.", status: 500 };
        })
        .then((data) => {
          clearInterval(timer);
          send(JSON.stringify(data));
          try { controller.close(); } catch { /* the page already left */ }
        });
    },
    cancel() { clearInterval(timer); }
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no"
    }
  });
};

async function handle(request, body) {
  const { task, prompt, images, frameTimes, frameNotes, framesStamped, reservationId, rating, sport, result } = body || {};
  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const firebaseProject = "athlescan-auth";

  if (!supabaseUrl || !serviceKey) {
    return json({ error: "Supabase is not configured in Netlify." }, 500);
  }

  if (!["status", "reserve", "moment", "analyze", "plan", "feedback", "cancel", "finalize", "history", "delete",
        "train_list", "train_start", "train_save", "train_compare", "train_photo", "train_delete"].includes(task)) {
    return json({ error: "Unknown task." }, 400);
  }

  const bearer = request.headers.get("authorization") || "";
  let userId, guestCookie = null;

  if (/^Bearer \S+$/i.test(bearer)) {
    try {
      const user = await verifyFirebaseToken(
        bearer.replace(/^Bearer /i, ""),
        firebaseProject
      );

      userId = "firebase:" + user.uid;
    } catch (e) {
      console.error("Firebase authentication failed:", e.message);
      return json({
        error: "Your Google sign-in is invalid or expired. Please sign in again."
      }, 401);
    }
  } else {
    const origin = request.headers.get("origin");
    if (origin && new URL(origin).origin !== new URL(request.url).origin) {
      return json({ error: "Invalid request origin." }, 403);
    }

    const secret = serviceKey;
    const cookies = request.headers.get("cookie") || "";

    const match = cookies.match(/(?:^|;\s*)athlescan_guest=([^;]+)/);
    const existing = match
      ? await verifyGuestCookie(decodeURIComponent(match[1]), secret)
      : null;

    const guestId = existing || crypto.randomUUID();
    userId = "guest:" + guestId;

    if (!existing) {
      const value = await signGuestCookie(guestId, secret);
      guestCookie =
        "athlescan_guest=" + encodeURIComponent(value) +
        "; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax";
    }
  }

  const respond = (data, code = 200) => json(data, code, guestCookie);

  // An analysis runs as a few short requests, because long ones can be cut off.
  // The ticket proves that later requests belong to the same reserved analysis.
  const ticketFor = (id, ends) => guestHmac("ticket:" + id + ":" + userId + ":" + ends, serviceKey);
  async function makeTicket(id) {
    const ends = Date.now() + 6 * 60 * 1000;
    return ends + "." + await ticketFor(id, ends);
  }
  async function validTicket(value, id) {
    const m = /^(\d{13})\.([0-9a-f]{64})$/.exec(typeof value === "string" ? value : "");
    if (!m || Number(m[1]) < Date.now()) return false;
    const expected = await ticketFor(id, m[1]);
    let difference = 0;
    for (let i = 0; i < 64; i++) difference |= expected.charCodeAt(i) ^ m[2].charCodeAt(i);
    return difference === 0;
  }
  // The unfinished analysis travels through the browser encrypted, so it can't be read or changed there.
  const draftKey = async () => crypto.subtle.importKey(
    "raw", await crypto.subtle.digest("SHA-256", new TextEncoder().encode("draft:" + serviceKey)),
    "AES-GCM", false, ["encrypt", "decrypt"]
  );
  async function sealDraft(value) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder().encode(JSON.stringify({ ...value, id: reservationId, userId, ends: Date.now() + 6 * 60 * 1000 }));
    return Buffer.concat([iv, new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await draftKey(), data))]).toString("base64");
  }
  async function openDraft(value) {
    try {
      const bytes = new Uint8Array(Buffer.from(String(value), "base64"));
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await draftKey(), bytes.slice(12));
      const draft = JSON.parse(new TextDecoder().decode(plain));
      return draft.id === reservationId && draft.userId === userId && draft.ends > Date.now() ? draft : null;
    } catch { return null; }
  }

  const serviceHeaders = {
    apikey: serviceKey,
    Authorization: "Bearer " + serviceKey,
    "Content-Type": "application/json"
  };

  // Guests get one completed analysis; after that they must sign in.
  const isGuest = userId.startsWith("guest:");
  const GUEST_LIMIT_MESSAGE =
    "You've used your free guest analysis. Sign in with Google to keep analyzing.";

  async function guestAnalysisUsed() {
    const r = await fetch(
      supabaseUrl + "/rest/v1/athlescan_analysis_history?" +
      new URLSearchParams({ user_id: "eq." + userId, select: "id", limit: "1" }),
      { headers: serviceHeaders, signal: AbortSignal.timeout(5000) }
    );
    if (!r.ok) throw Error("Guest usage check failed: " + r.status);
    return (await r.json()).length > 0;
  }

  if (isGuest && (task === "history" || task === "delete" || task.startsWith("train_"))) {
    return respond({
      error: task.startsWith("train_")
        ? "Sign in with Google to save your training."
        : "Sign in with Google to view your dashboard.",
      signInRequired: true
    }, 401);
  }

  const validReservationId = (value) =>
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

  if (task === "delete") {
    if (!validReservationId(reservationId)) {
      return respond({ error: "Invalid analysis reference." }, 400);
    }
    try {
      const deleted = await rpc("athlescan_delete_analysis", {
        p_reservation_id: reservationId,
        p_user_id: userId
      });
      if (deleted !== true) {
        return respond({ error: "Analysis not found." }, 404);
      }
      return respond({ deleted: true });
    } catch (error) {
      console.error("Analysis deletion failed:", error.message);
      return respond({ error: "Could not delete analysis. Refresh your dashboard and try again." }, 502);
    }
  }

  // Dashboard history is stored per authenticated account or signed guest cookie.
  if (task === "history") {
    try {
      const url = supabaseUrl + "/rest/v1/athlescan_analysis_history?" +
        new URLSearchParams({
          user_id: "eq." + userId,
          select: "id,reservation_id,sport,action,score,summary,strengths,fixes,created_at",
          order: "created_at.desc",
          limit: "100"
        });

      const r = await fetch(url, { headers: serviceHeaders });

      if (!r.ok) {
        throw Error(
          "History query failed: " +
          r.status + " " +
          (await r.text()).slice(0, 300)
        );
      }

      return respond({ analyses: await r.json() });

    } catch (error) {
      console.error(error);
      return respond({
        error: "Could not load analysis history. Make sure the dashboard SQL has been installed."
      }, 502);
    }
  }

  // ---- Train tab: practice plans saved to a signed-in account.
  if (task.startsWith("train_")) {
    const MAX_ACTIVE = 3;
    const table = supabaseUrl + "/rest/v1/athlescan_training";
    const columns = "id,sport,skill,focus,start_score,fixes,plan,progress,done_on,trained_on,status,result,created_at,finished_at";
    const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
    const finished = (progress) => progress.every((day) => day.flat().every(Boolean));

    async function db(query, options = {}) {
      const r = await fetch(table + "?" + new URLSearchParams(query), {
        ...options,
        headers: { ...serviceHeaders, Prefer: "return=representation" },
        signal: AbortSignal.timeout(8000)
      });
      if (!r.ok) {
        const detail = (await r.text()).slice(0, 300);
        const error = Error("Training query failed: " + r.status + " " + detail);
        error.missingPhoto = /photo/.test(detail) && /PGRST204|42703/.test(detail);
        error.missingTable = r.status === 404 || /PGRST205|42P01/.test(detail);
        throw error;
      }
      return r.json();
    }

    const mine = (id) => ({ id: "eq." + id, user_id: "eq." + userId, select: columns });

    try {
      if (task === "train_list") {
        return respond({
          trainings: await db({
            user_id: "eq." + userId, select: columns, order: "created_at.desc", limit: "100"
          })
        });
      }

      if (task === "train_start") {
        const whole = (v, low, high) => Math.min(high, Math.max(low, Math.round(Number(v)) || low));
        // Workouts have a length. Older 5-day plans do not.
        const minutes = [15, 30, 60].includes(body.plan?.minutes) ? body.plan.minutes : null;
        const days = (Array.isArray(body.plan?.days) ? body.plan.days : []).slice(0, 7).map((d) => ({
          focus: str(d?.focus, 40),
          title: str(d?.title, 80) || str(d?.focus, 80),
          why: str(d?.why, 240),
          fix: Number.isInteger(d?.fix) && d.fix > 0 && d.fix < 6 ? d.fix : 0,
          drills: (Array.isArray(d?.drills) ? d.drills : []).slice(0, 14).map((k) => ({
            ...(minutes ? {
              part: str(k?.part, 80),
              fix: whole(k?.fix, 0, 5),
              minutes: whole(k?.minutes, 1, 60),
              rest: whole(k?.rest, 0, 300)
            } : {}),
            name: str(k?.name, 80),
            how: str(k?.how, 400),
            reps: str(k?.reps, 40),
            sets: whole(k?.sets, 1, 6)
          })).filter((k) => k.name)
        })).filter((d) => d.drills.length);

        const cleanSport = str(sport, 100);
        const skill = str(body.skill, 80);
        if (!days.length || !cleanSport || !skill) {
          return respond({ error: "This plan is incomplete. Build it again, then start training." }, 400);
        }

        const existing = await db({
          user_id: "eq." + userId, select: "progress,status", limit: "300"
        });
        if (existing.filter((t) => t.status === "active" && !finished(t.progress)).length >= MAX_ACTIVE) {
          return respond({
            error: "You can train " + MAX_ACTIVE + " plans at a time. Finish or remove one in Train first."
          }, 409);
        }
        if (existing.length >= 300) {
          return respond({ error: "Your training list is full. Remove an old plan first." }, 409);
        }

        const photo = typeof body.photo === "string" && body.photo.length <= 160000 &&
          /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(body.photo) ? body.photo : null;
        const insert = (extra) => db({ select: columns }, {
          method: "POST",
          body: JSON.stringify({
            ...extra,
            user_id: userId,
            sport: cleanSport,
            skill,
            focus: str(body.focus, 200),
            start_score: Number.isInteger(body.score) && body.score >= 0 && body.score <= 100 ? body.score : null,
            fixes: (Array.isArray(body.fixes) ? body.fixes : []).slice(0, 5).map((f) => str(f, 60)).filter(Boolean),
            plan: { ...(minutes ? { minutes } : {}), days, tip: str(body.plan.tip, 300) },
            progress: days.map((d) => d.drills.map((k) => Array(k.sets).fill(false))),
            done_on: days.map(() => null)
          })
        });
        // Training still starts if the photo column has not been added yet.
        const [training] = await (photo
          ? insert({ photo }).catch((e) => { if (!e.missingPhoto) throw e; return insert({}); })
          : insert({}));
        return respond({ training });
      }

      if (!validReservationId(body.trainingId)) {
        return respond({ error: "Invalid training reference." }, 400);
      }

      if (task === "train_photo") {
        const [found] = await db({ ...mine(body.trainingId), select: "photo" }).catch((e) => {
          if (!e.missingPhoto) throw e;
          return [{ photo: null }];
        });
        return found
          ? respond({ photo: found.photo })
          : respond({ error: "Training not found." }, 404);
      }

      if (task === "train_delete") {
        const gone = await db(mine(body.trainingId), { method: "DELETE" });
        return gone.length
          ? respond({ deleted: true })
          : respond({ error: "Training not found." }, 404);
      }

      const [row] = await db({ ...mine(body.trainingId), limit: "1" });
      if (!row) return respond({ error: "Training not found." }, 404);

      if (task === "train_save") {
        const next = body.progress;
        const fits = Array.isArray(next) && next.length === row.plan.days.length &&
          next.every((day, i) => Array.isArray(day) && day.length === row.plan.days[i].drills.length &&
            day.every((sets, k) => Array.isArray(sets) && sets.length === row.plan.days[i].drills[k].sets &&
              sets.every((v) => typeof v === "boolean")));

        // The athlete's own calendar date, which can be a day off from the server's.
        const today = str(body.today, 10);
        const gap = Math.abs(Date.parse(today + "T12:00:00Z") - Date.now());
        if (!fits || !/^\d{4}-\d{2}-\d{2}$/.test(today) || !(gap < 48 * 3600e3)) {
          return respond({ error: "Could not save that. Refresh and try again." }, 400);
        }
        if (row.status !== "active") {
          return respond({ error: "This training is already finished." }, 409);
        }

        const doneOn = next.map((day, i) => day.flat().every(Boolean) ? row.done_on[i] || today : null);
        // Unticking today's day takes it off the streak. Repeating the plan does not.
        const undone = next.flat(2).some(Boolean) &&
          row.done_on.some((d, i) => d === today && !doneOn[i]);
        const trainedOn = [...new Set([
          ...row.trained_on.filter((d) => d !== today || !undone), ...doneOn.filter(Boolean)
        ])].sort().slice(-400);

        const [training] = await db(mine(row.id), {
          method: "PATCH",
          body: JSON.stringify({ progress: next, done_on: doneOn, trained_on: trainedOn })
        });
        return respond({ training });
      }

      // train_compare: attach a newer saved analysis to show before and after.
      if (!validReservationId(reservationId)) {
        return respond({ error: "Invalid analysis reference." }, 400);
      }
      const h = await fetch(
        supabaseUrl + "/rest/v1/athlescan_analysis_history?" + new URLSearchParams({
          user_id: "eq." + userId, reservation_id: "eq." + reservationId,
          select: "sport,score,fixes,created_at", limit: "1"
        }),
        { headers: serviceHeaders, signal: AbortSignal.timeout(8000) }
      );
      if (!h.ok) throw Error("History lookup failed: " + h.status);
      const [analysis] = await h.json();
      const score = Number(analysis?.score);
      if (!analysis || analysis.sport !== row.sport || !Number.isFinite(score)) {
        return respond({ error: "That analysis does not match this training." }, 404);
      }

      const complete = finished(row.progress);
      const [training] = await db(mine(row.id), {
        method: "PATCH",
        body: JSON.stringify({
          result: {
            score: Math.round(score),
            next: (Array.isArray(analysis.fixes) ? analysis.fixes : [])
              .map((f) => str(f?.area, 60)).filter(Boolean).slice(0, 5)
          },
          ...(complete ? { status: "finished", finished_at: new Date().toISOString() } : {})
        })
      });
      return respond({ training });

    } catch (error) {
      console.error(error);
      return respond({
        error: error.missingTable
          ? "Training isn't set up yet. Run the Train setup SQL in Supabase."
          : "Could not reach your training. Please try again."
      }, 502);
    }
  }

  if (task === "status" || task === "reserve") {
    try {
      if (isGuest && await guestAnalysisUsed()) {
        return task === "status"
          ? respond({ remaining: 0, retryAt: null, guestLimit: true })
          : respond({ error: GUEST_LIMIT_MESSAGE, guestLimit: true, remaining: 0 }, 403);
      }

      const rpc = task === "status"
        ? "athlescan_v2_status"
        : "athlescan_v2_reserve";

      const r = await fetch(supabaseUrl + "/rest/v1/rpc/" + rpc, {
        method: "POST",
        headers: serviceHeaders,
        body: JSON.stringify({ p_user_id: userId })
      });

      if (!r.ok) {
        throw Error(
          "Usage RPC failed: " +
          r.status + " " +
          (await r.text()).slice(0, 300)
        );
      }

      const data = await r.json();

      if (task === "status") {
        return respond({
          remaining: isGuest ? Math.min(1, data.remaining) : data.remaining,
          retryAt: data.retry_at
        });
      }

      if (!data.allowed) {
        return respond({
          error: "User limit reached. Try again at " +
            new Date(data.retry_at).toLocaleString() + ".",
          retryAt: data.retry_at,
          remaining: 0
        }, 429);
      }

      if (typeof data.reservation_id !== "string") {
        throw Error("Reservation ID missing from RPC");
      }

      return respond({
        reservationId: data.reservation_id,
        ticket: await makeTicket(data.reservation_id),
        remaining: isGuest ? 0 : data.remaining
      });

    } catch (e) {
      console.error(e);
      return respond({
        error: "Could not " +
          (task === "status" ? "check" : "reserve") +
          " your analysis limit. Please try again."
      }, 502);
    }
  }

  if (task === "feedback") {
    if (
      !Number.isInteger(rating) ||
      rating < 1 ||
      rating > 5 ||
      !validReservationId(reservationId)
    ) {
      return respond({
        error: "Invalid feedback rating or analysis reference."
      }, 400);
    }

    try {
      const r = await fetch(
        supabaseUrl + "/rest/v1/rpc/athlescan_submit_feedback",
        {
          method: "POST",
          headers: serviceHeaders,
          body: JSON.stringify({
            p_user_id: userId,
            p_reservation_id: reservationId,
            p_rating: rating,
            p_sport: typeof sport === "string"
              ? sport.slice(0, 100)
              : ""
          })
        }
      );

      if (!r.ok) {
        if (r.status === 409) {
          return respond({
            error: "Feedback has already been submitted for this analysis."
          }, 409);
        }

        throw Error(
          "Feedback RPC failed: " +
          r.status + " " +
          (await r.text()).slice(0, 300)
        );
      }

      if (await r.json() !== true) {
        return respond({
          error: "Feedback could not be accepted for this analysis."
        }, 403);
      }

      return respond({ saved: true });

    } catch (e) {
      console.error(e);
      return respond({
        error: "Could not save feedback. Please try again."
      }, 502);
    }
  }

  const reservationArgs = {
    p_reservation_id: reservationId,
    p_user_id: userId
  };

  let claimed = false;
  let finalizationStarted = false;

  async function updateReservation(name) {
    return (await rpc(name, reservationArgs)) === true;
  }

  async function releaseFailedAnalysis() {
    if (
      task !== "analyze" ||
      !validReservationId(reservationId) ||
      finalizationStarted
    ) return;

    const name = claimed
      ? "athlescan_v2_fail"
      : "athlescan_v2_cancel";

    for (let i = 0; i < 2; i++) {
      try {
        await updateReservation(name);
        return;
      } catch (error) {
        console.warn(
          "Reservation cleanup failed:",
          error.message
        );
      }
    }
  }

  async function historyExists() {
    try {
      const query = new URLSearchParams({
        user_id: "eq." + userId,
        reservation_id: "eq." + reservationId,
        select: "id",
        limit: "1"
      });

      const response = await fetch(
        supabaseUrl +
        "/rest/v1/athlescan_analysis_history?" +
        query,
        {
          headers: serviceHeaders,
          signal: AbortSignal.timeout(5000)
        }
      );

      return response.ok &&
        (await response.json()).length > 0;

    } catch (error) {
      console.warn(
        "History recovery failed:",
        error.message
      );

      return false;
    }
  }

  async function rpc(name, args) {
    const response = await fetch(supabaseUrl + "/rest/v1/rpc/" + name, {
      method: "POST",
      headers: serviceHeaders,
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(5000)
    });

    if (!response.ok) {
      throw Error(name + " failed: " + response.status);
    }

    return await response.json();
  }

  if (task === "finalize") {
    return respond({
      error: "Please refresh to use the updated analysis workflow."
    }, 409);
  }

  if (task === "cancel") {
    if (!validReservationId(reservationId)) {
      return respond({
        error: "Invalid reservation."
      }, 400);
    }

    try {
      let released = await updateReservation("athlescan_v2_cancel");
      // A request that was cut off never got to give the analysis back.
      if (!released && await validTicket(body.ticket, reservationId)) {
        released = await updateReservation("athlescan_v2_fail");
      }

      if (!released) {
        console.warn(
          "Reservation cancellation returned false; reservation may already be closed."
        );
      }

      return respond({ released });

    } catch (error) {
      console.error("Could not cancel reservation:", error);

      return respond({
        error: "Could not cancel reservation."
      }, 502);
    }
  }

  if (typeof prompt !== "string" || !prompt.trim()) {
    if (task === "analyze" && typeof reservationId === "string") {
      await releaseFailedAnalysis();
    }

    return respond({
      error: "The request is missing its prompt."
    }, 400);
  }

  if (task === "analyze" && !validReservationId(reservationId)) {
    return respond({
      error: "Start a new analysis to obtain a valid reservation."
    }, 403);
  }

  const stage = task === "analyze" && ["strong", "fast", "quick", "check"].includes(body.stage) ? body.stage : null;
  const hasTicket = task === "analyze" && await validTicket(body.ticket, reservationId);
  const draft = stage === "check" ? await openDraft(body.draft) : null;
  if (stage === "check" && !draft) {
    return respond({ error: "This analysis expired. Please try again." }, 409);
  }

  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    await releaseFailedAnalysis();

    return respond({
      error: "The AI service is not configured yet. Ask the site administrator to add GEMINI_API_KEY in Netlify."
    }, 500);
  }

  const parts = [{ text: prompt.slice(0, 18000) }];

  // One consistent set of rules. If the page sends older wording, these win.
  const ANALYST_RULES = [
    "You are an experienced coach reviewing one athlete's technique from still frames of a single video clip. Your feedback must be true for THIS athlete in THESE images. If any other text conflicts with these rules, follow these rules.",
    "",
    "HOW TO WORK, in this order:",
    "1. Pick the athlete performing the skill and stay with that person in every frame. Note the camera angle and what it hides.",
    "2. Name the exact action, as specifically as the frames support. The sport and focus the user chose are strong hints, but describe what is really there.",
    "3. List keyComponents: the technique points that decide success in this exact action, most important first.",
    "4. Go through every frame in order and note where the key body parts are. If phases is asked for, write exactly one entry per frame, in order, in at most 16 words. Describe only; do not judge yet.",
    "5. componentReview: 5 or 6 checks, primary components first, each observation in at most 14 words. Compare what you described with sound technique for this action at this moment of the movement. Mark each sound, fault or not_visible.",
    "6. fixes: write up only faults you found in step 5, then smaller refinements that are still visible.",
    "7. strengths, then rubric, then summary, all based on what you wrote above.",
    "",
    "WHAT COUNTS AS A FAULT",
    "- Judge a position only at the moment it matters. A bent arm during the wind-up is not a fault if it is straight at contact.",
    "- Before you report a fault, look at that image again and ask what a doubtful coach would say: normal style, normal for this phase, or just the camera angle? If one of those fits better, do not report it.",
    "- Never report what is hidden, cut off, blurred or outside the picture. A side view cannot show knees caving in; a front view cannot show forward lean well.",
    "- Joint angles in the frame labels are rough 2D computer estimates. Use them as a hint and trust the image when they disagree. Never quote an angle, speed or distance.",
    "- Ignore body shape, clothing, background and video quality.",
    "",
    "FIXES",
    "- Always give 5. Start with the real faults. If there are fewer than 5, fill up with the most useful refinements and mark those low. Each must be a different problem, not the same one reworded or its side effect.",
    "- Set confidence honestly. high: plainly visible. medium: visible, but the angle or timing leaves some doubt. low: a guess or a general refinement. Never raise confidence to fill the list.",
    "- componentImportance: primary, secondary or supporting for this action. faultSize: major, moderate or minor for this athlete.",
    "- frame: the one image that shows the fault best. Its number is printed in the black box in the top-left corner, or in the label just before the image. candidateFrames: every frame that shows it.",
    "- evidence: what is visible in that image, naming the body part, its position and the moment. Good: 'At foot plant the left knee is almost straight and the hips are behind the foot.' Bad: 'Poor knee bend.'",
    "- issue: the fault and what it costs the athlete, in one plain sentence a 12-year-old understands.",
    "- fix: one cue the athlete can feel and use on the next try. Good: 'Land with your knee soft, like stepping onto thin ice.' Bad: 'Improve your knee bend.'",
    "- drill: one simple, safe drill for exactly this fault, with reps or time.",
    "- criterion: the technique principle you judged against, in a few words.",
    "- bodyPart: the joint or region, using the athlete's own left and right. When the athlete faces the camera, their left is on the right side of the image.",
    "- box_2d: a tight box around only that body part in the chosen frame, as [ymin, xmin, ymax, xmax] on a 0-1000 scale. Use null if you cannot place it.",
    "",
    "RUBRIC, 0 to 100 for each of setup, execution, control and finish, or null when it is not visible. Use the full scale and match your findings:",
    "90-100 elite, only tiny refinements. 75-89 advanced, minor faults. 60-74 solid, one or two clear faults. 40-59 developing, a major fault or several moderate ones. 0-39 beginner, the basic pattern is missing.",
    "Do not drift to the middle, and do not be kinder or harsher because of age.",
    "",
    "ASSESSABLE: false only if no athlete is performing a skill, the clip clearly shows a different sport from the chosen one, or the athlete cannot be made out in nearly every frame. Then say why in problem, in one friendly sentence with what to film instead. An imperfect clip is still assessable.",
    "",
    "STYLE: speak to the athlete as 'you', in short everyday sentences. Be direct and encouraging. Summary: two sentences, first the biggest thing helping them, then the one change that matters most."
  ].join("\n");

  if (task === "analyze") {
    if (
      !Array.isArray(images) ||
      images.length < 1 ||
      images.length > 12
    ) {
      await releaseFailedAnalysis();

      return respond({
        error: "Each analysis request must contain 1–12 frames."
      }, 400);
    }

    if (!Array.isArray(frameTimes) || frameTimes.length !== images.length ||
        !frameTimes.every((t, i) => typeof t === "string" && /^\d+\.\d{2}$/.test(t) && Number.isFinite(Number(t)) && (i === 0 || Number(t) >= Number(frameTimes[i-1])))) {
      await releaseFailedAnalysis();
      return respond({ error: "Invalid frame timestamps. Refresh and try again." }, 400);
    }

    for (const [i, image] of images.entries()) {
      if (
        typeof image !== "string" ||
        !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image) ||
        image.length > 2_000_000
      ) {
        await releaseFailedAnalysis();

        return respond({
          error: "A video frame was invalid or too large. Try a shorter or smaller clip."
        }, 400);
      }

      const data = image.slice(image.indexOf(",") + 1);

      const note = typeof frameNotes?.[i] === "string" ? frameNotes[i].slice(0, 300) : "";
      parts.push({ text: `Frame ${i + 1} at ${frameTimes[i]} seconds${note ? ". " + note : ""}` + (framesStamped === true ? ` (printed on the image as F${i + 1})` : "") });
      parts.push({
        inlineData: {
          mimeType: "image/jpeg",
          data
        }
      });
    }
  }

  if (task === "analyze") {
    if (typeof sport !== "string" || !sport.trim()) {
      await releaseFailedAnalysis();

      return respond({
        error: "Select a sport."
      }, 400);
    }

    try {
      // Checked again here in case a second tab finished an analysis first.
      if (isGuest && await guestAnalysisUsed()) {
        await releaseFailedAnalysis();
        return respond({ error: GUEST_LIMIT_MESSAGE, guestLimit: true }, 403);
      }

      if (!draft && await updateReservation("athlescan_v2_claim") !== true &&
          !(hasTicket && (stage === "fast" || stage === "quick"))) {
        return respond({
          error: "Analysis already started or expired. Refresh and try again."
        }, 409);
      }

      claimed = true;

    } catch (e) {
      console.error(e);
      await releaseFailedAnalysis();

      return respond({
        error: "Could not verify analysis reservation."
      }, 502);
    }
  }

  // Time for the AI in this request. Netlify stops a function at 60 seconds, so the main step gets 50.
  // Without the keep-alive signal it has to be much shorter. ANALYSIS_SECONDS changes the main step.
  const seconds = Number(process.env.ANALYSIS_SECONDS);
  const budget = { quick: 9, fast: 21, check: body.skipCheck === true ? 0 : body.keepAlive === true ? 32 : 20 }[stage] ??
    (seconds >= 8 && seconds <= 55 ? seconds : (stage === "strong" || task === "plan") && body.keepAlive === true ? 50 : 23);
  const deadline = Date.now() + budget * 1000;
  const timeLeft = () => deadline - Date.now();

  const lite = "gemini-3.5-flash-lite";
  const strong = process.env.GEMINI_MODEL || "gemini-helium";
  const backup = process.env.GEMINI_FALLBACK_MODEL || "gemini-4-hydrogen";

  async function callGemini({ model, contents, schema, level, ms }) {
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/" +
      encodeURIComponent(model) + ":generateContent",
      {
        method: "POST",
        signal: AbortSignal.timeout(Math.max(1000, ms)),
        headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(task === "analyze" ? { systemInstruction: { parts: [{ text: ANALYST_RULES }] } } : {}),
          contents: [{ role: "user", parts: contents }],
          generationConfig: {
            thinkingConfig: { thinkingLevel: level },
            // Thinking counts toward this limit, so a low cap cuts answers off.
            maxOutputTokens: 32768,
            responseMimeType: "application/json",
            ...(schema ? { responseSchema: schema } : {})
          }
        })
      }
    );
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const error = Error(model + " returned " + response.status + ": " + String(data?.error?.message || "").slice(0, 300));
      error.status = response.status;
      throw error;
    }
    const text = (data?.candidates?.[0]?.content?.parts || [])
      .filter((part) => !part.thought).map((part) => part.text || "").join("").trim();
    let value = null;
    try { value = JSON.parse(text); } catch { /* handled below */ }
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) {
      throw Error(model + " gave an unreadable answer: " +
        (data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || "unknown"));
    }
    return value;
  }

  const text = { type: "STRING" };
  const choice = (...values) => ({ type: "STRING", enum: values });
  const box = { type: "ARRAY", nullable: true, minItems: 4, maxItems: 4, items: { type: "INTEGER" } };
  const object = (properties, extra = {}) => ({
    type: "OBJECT", propertyOrdering: Object.keys(properties),
    required: Object.keys(properties), properties, ...extra
  });
  const grade = { type: "NUMBER", nullable: true };

  // Quick first step: find the moment that matters, so the 12 frames are taken around it.
  if (task === "moment") {
    const sheets = Array.isArray(images) ? images : [];
    const tiles = Number(body.tiles);
    if (!sheets.length || sheets.length > 2 || !Number.isInteger(tiles) || tiles < 4 || tiles > 24 ||
        !sheets.every((s) => typeof s === "string" && s.length <= 700000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(s))) {
      return respond({ error: "Invalid preview." }, 400);
    }
    try {
      // Only for people who still have an analysis left.
      if (isGuest && await guestAnalysisUsed()) return respond({ error: GUEST_LIMIT_MESSAGE, guestLimit: true }, 403);
      const usage = await rpc("athlescan_v2_status", { p_user_id: userId });
      if (!(usage?.remaining > 0)) return respond({ error: "No analyses left right now." }, 403);

      const clean = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
      const answer = await callGemini({
        model: lite, level: "LOW", ms: 8500,
        schema: object({ athlete: text, story: text, keyMoment: text, tile: { type: "INTEGER" }, sure: { type: "BOOLEAN" } }),
        contents: [
          ...sheets.map((s) => ({ inlineData: { mimeType: "image/jpeg", data: s.slice(s.indexOf(",") + 1) } })),
          { text:
            `This is one video cut into ${tiles} small pictures in time order, left to right, then top to bottom. Each has its number in the corner.\n` +
            `Sport: ${clean(sport, 100)}. Skill the athlete wants checked: ${clean(body.focus, 200) || "the main skill"}.\n` +
            "Find the picture closest to the key moment of that skill: ball contact, release, takeoff, landing, the deepest or most stretched position, or whatever decides it. " +
            "Do not pick walking up, getting ready, standing around, or celebrating. The athlete may be small or far away at the key moment, so look closely. " +
            "If the skill repeats, pick the clearest single repetition. If it is continuous, like swimming or running, pick a clear moment in the middle.\n" +
            "athlete: who is performing. story: what happens across the pictures, in at most 40 words. keyMoment: what you are looking for. tile: its number. sure: false if the skill never happens in these pictures."
          }
        ]
      });
      const good = answer.sure !== false && Number.isInteger(answer.tile) && answer.tile >= 1 && answer.tile <= tiles;
      console.info("[AthleScan moment]", JSON.stringify(answer).slice(0, 500));
      return respond({ tile: good ? answer.tile : null });
    } catch (error) {
      console.warn("Moment search failed:", error.message);
      return respond({ tile: null });
    }
  }

  const fixesSchema = {
    type: "ARRAY",
    minItems: 3,
    maxItems: 5,
    items: object({
      area: text,
      bodyPart: choice("head", "left_shoulder", "right_shoulder", "left_elbow", "right_elbow",
        "left_wrist", "right_wrist", "left_hip", "right_hip", "hips", "torso",
        "left_knee", "right_knee", "left_ankle", "right_ankle",
        "left_foot", "right_foot", "other"),
      candidateFrames: { type: "ARRAY", items: { type: "INTEGER" } },
      frame: { type: "INTEGER" },
      evidence: text,
      visibility: choice("clear", "uncertain"),
      box_2d: box,
      issue: text,
      criterion: text,
      fix: text,
      drill: text,
      componentImportance: choice("primary", "secondary", "supporting"),
      faultSize: choice("major", "moderate", "minor"),
      confidence: choice("high", "medium", "low")
    })
  };

  const phasesSchema = {
    type: "ARRAY",
    items: object({
      printedNumber: { type: "INTEGER" }, different: text, phase: text, observation: text,
      confidence: choice("high", "medium", "low")
    })
  };

  // The AI writes these in order: it looks first, then judges, and scores last.
  const analysisSchema = task !== "analyze" ? null : object({
    assessable: { type: "BOOLEAN" },
    problem: text,
    cameraView: text,
    instrument: text,
    action: text,
    keyComponents: { type: "ARRAY", items: text },
    componentReview: {
      type: "ARRAY", maxItems: 6,
      items: object({
        component: text, frame: { type: "INTEGER" }, observation: text,
        status: choice("sound", "fault", "not_visible")
      })
    },
    fixes: fixesSchema,
    strengths: { type: "ARRAY", items: text },
    rubric: object({ setup: grade, execution: grade, control: grade, finish: grade }),
    summary: text
  });

  const workoutCount = [2, 3].includes(body.count) ? body.count : 5;
  const workoutSchema = task !== "plan" || ![15, 30, 60].includes(body.minutes) ? null : object({
    intro: text,
    workouts: {
      type: "ARRAY", minItems: workoutCount, maxItems: workoutCount,
      items: object({
        focus: text, title: text, why: text,
        drills: {
          type: "ARRAY",
          items: object({
            slot: { type: "INTEGER" }, name: text, reps: text,
            seconds: { type: "INTEGER" }, rest: { type: "INTEGER" }, how: text
          })
        }
      })
    },
    tip: text
  });

  try {
    // Try the strongest model first. If it is busy or out of quota, move on right away.
    // If it is too slow, the page asks again with a faster one in a new request.
    const attempts = draft ? []
      : task === "plan"
      ? [
          // Right after an analysis the small model can be over its per-minute limit, and that
          // clears by itself. So wait a little and ask again instead of showing an error.
          { model: lite, level: "LOW", keep: budget * 500, need: 5000 },
          { model: lite, level: "LOW", keep: budget * 300, need: 9000, wait: 2000 },
          { model: backup, level: "LOW", keep: 7000, need: 14000 },
          { model: strong, level: "LOW", keep: 7000, need: 14000 },
          { model: lite, level: "LOW", keep: 0, need: 5000, wait: 5000 },
          { model: lite, level: "LOW", keep: 0, need: 5000, wait: 10000 },
          { model: lite, level: "LOW", keep: 0, need: 5000, wait: 15000 }
        ]
      : stage === "quick"
      ? [{ model: lite, level: "LOW", keep: 0, need: 0 }]
      : stage === "fast"
      ? [
          { model: lite, level: "MEDIUM", keep: 8000, need: 5000 },
          { model: lite, level: "LOW", keep: 0, need: 5000 }
        ]
      : [
          { model: strong, level: "LOW", keep: stage ? 0 : 9000, need: 5000 },
          { model: backup, level: "LOW", keep: stage ? 0 : 9000, need: 13000 },
          { model: lite, level: "LOW", keep: 0, need: 6000 }
        ];

    // The frame-by-frame breakdown. Neighboring frames look almost the same, so each request
    // only gets 4 of them and has to read the number printed on every picture it describes.
    async function describeFrames(first) {
      const numbers = images.map((_, i) => i + 1).slice(first, first + 4);
      const shots = parts.slice(1 + first * 2, 1 + (first + numbers.length) * 2);
      const answer = await callGemini({
        model: lite, level: "MEDIUM", ms: timeLeft() - 500, schema: object({ phases: phasesSchema }),
        contents: [
          { text: prompt.slice(0, 6000) },
          ...shots,
          { text:
            `Now describe ONLY the ${numbers.length} pictures above, numbers ${numbers.join(", ")}: one entry each, in order. Only fill phases. ` +
            "They are fractions of a second apart, so do each one separately: look at it, read its number, describe it, then go to the next. " +
            "printedNumber: the number in the black box in its top-left corner. " +
            "different: what is different in this picture from the one before it, in at most 12 words. " +
            "phase: a 1 to 3 word name for this exact moment, like Backswing. " +
            "observation: where the arms, legs and ball (or gear) are in THIS picture, in at most 16 words, speaking to the athlete as you. " +
            "Never describe what is about to happen or just happened. Only say contact, landing or release if this picture shows it."
          }
        ]
      });
      const list = Array.isArray(answer.phases) ? answer.phases.slice(0, numbers.length) : [];
      // Trust the printed numbers when they make sense. Otherwise go by the order.
      const read = list.map((x) => x?.printedNumber);
      const sound = read.every((n) => numbers.includes(n)) && new Set(read).size === read.length;
      if (!sound && list.length !== numbers.length) return [];
      return list.map((x, i) => ({
        frame: sound ? read[i] : numbers[i], phase: x?.phase, observation: x?.observation, confidence: x?.confidence
      }));
    }
    const phasesReady = task === "analyze" && !draft && stage !== "quick"
      ? Promise.all([0, 4, 8].filter((first) => first < images.length).map((first) =>
          describeFrames(first).catch((error) => { console.warn("Breakdown part skipped:", error.message); return []; })
        )).then((groups) => groups.flat())
      : null;

    let parsed = draft?.parsed || null;
    let used = draft?.used || null;
    let busy = false;

    // Which AI ran and for how long, without private details. The page writes it to the browser console.
    const steps = [];
    for (const attempt of attempts) {
      if (timeLeft() < attempt.need + (attempt.wait || 0)) continue;
      if (attempt.wait) await new Promise((done) => setTimeout(done, attempt.wait));
      const began = Date.now();
      try {
        parsed = await callGemini({
          model: attempt.model, contents: parts, schema: analysisSchema || workoutSchema,
          level: attempt.level, ms: timeLeft() - attempt.keep
        });
        used = attempt.model;
        steps.push(used + " finished in " + Math.round((Date.now() - began) / 1000) + "s");
        console.info("[AthleScan model]", used, Date.now() - began + "ms");
        break;
      } catch (error) {
        console.warn("[AthleScan model failed]", Date.now() - began + "ms", error.message);
        steps.push(attempt.model + " failed after " + Math.round((Date.now() - began) / 1000) + "s: " +
          (error.status ? "code " + error.status : error.name === "TimeoutError" || error.name === "AbortError" ? "too slow" : "bad answer"));
        if (error.status === 429 || error.status === 503) busy = true;
        if (error.status === 401 || error.status === 403) break;
      }
    }

    if (!parsed) {
      if (stage === "strong" && hasTicket) return respond({ retry: true, steps });
      await releaseFailedAnalysis();
      return busy
        ? respond({ error: "Server is currently experiencing high demand. Please try again later.", steps }, 503)
        : respond({ error: "The AI could not finish this one. Please try again.", steps }, 502);
    }

    if (task === "analyze" && parsed.assessable === false) {
      await releaseFailedAnalysis();
      const why = typeof parsed.problem === "string" ? parsed.problem.trim().slice(0, 240) : "";
      return respond({
        error: (why || "We couldn't see the skill clearly in this clip. Try a closer, clearer video.") +
          " This didn't use up an analysis."
      }, 422);
    }

    if (phasesReady) {
      parsed.phases = await Promise.race([
        phasesReady, new Promise((done) => setTimeout(done, Math.max(500, Math.min(4000, timeLeft())), []))
      ]);
    }

    // Hand the finished first look back to the page, which asks for the double-check next.
    if (stage && !draft) return respond({ draft: await sealDraft({ parsed, used }), steps });

    if (task === "analyze") {
      parsed.fixes = Array.isArray(parsed.fixes) ? parsed.fixes : [];
      const word = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
      const validFrame = (n) => Number.isInteger(n) && n >= 1 && n <= images.length;

      // Gemini marks places as [ymin, xmin, ymax, xmax] from 0 to 1000. The page needs a center from 0 to 1.
      const placeBox = (f, b) => {
        const ok = Array.isArray(b) && b.length === 4 &&
          b.every((n) => Number.isFinite(n) && n >= 0 && n <= 1000) && b[2] > b[0] && b[3] > b[1];
        f.x = ok ? (b[1] + b[3]) / 2000 : null;
        f.y = ok ? (b[0] + b[2]) / 2000 : null;
        // The size helps the page draw the circle as big as the body part.
        f.w = ok ? (b[3] - b[1]) / 1000 : null;
        f.h = ok ? (b[2] - b[0]) / 1000 : null;
        return ok;
      };

      const swapSides = (v) => typeof v !== "string" ? v
        : v.replace(/\b(left|right)\b/gi, (side) => {
            const other = side.toLowerCase() === "left" ? "right" : "left";
            return side[0] === side[0].toUpperCase() ? other[0].toUpperCase() + other.slice(1) : other;
          });

      const prepare = (list) => (Array.isArray(list) ? list : []).filter((f) => {
        if (!f || typeof f !== "object" || !word(f.issue) || !word(f.fix) || !word(f.evidence)) return false;
        const listed = (Array.isArray(f.candidateFrames) ? f.candidateFrames : []).filter(validFrame);
        if (!validFrame(f.frame)) f.frame = listed[0];
        if (!validFrame(f.frame)) return false;
        f.confidence = word(f.confidence);
        f.visibility = word(f.visibility);
        placeBox(f, f.box_2d);
        delete f.candidateFrames;
        delete f.box_2d;
        return true;
      });
      const usable = (f) => ["high", "medium"].includes(f.confidence) && f.visibility === "clear";

      const found = prepare(parsed.fixes);
      let fixes = found;
      let removed = 0;

      // Spare ideas, made at the same time as the double-check, in case it leaves fewer than 3 fixes.
      const already = () => found.map((f) => `${f.area}: ${f.issue}`).join("; ").slice(0, 1500) || "nothing";
      const spareReady = timeLeft() > 6000
        ? callGemini({
            model: lite, level: "LOW", ms: timeLeft() - 1500,
            schema: object({ fixes: fixesSchema }),
            contents: [...parts, { text:
              "EXTRA IDEAS. The action is: " + String(parsed.action || "").slice(0, 200) + ". Already covered: " + already() + ". " +
              "Give exactly 3 different refinements for body parts or moments that are not covered yet. " +
              "They can be small, but each must match what its frame really shows. Return only these 3."
            }]
          }).then((x) => prepare(x.fixes), (error) => { console.warn("Spare ideas skipped:", error.message); return []; })
        : Promise.resolve([]);

      // Double-check: look at the frames again with one question, is each claim really true?
      if (fixes.length && timeLeft() > 9000) {
        try {
          const review = await callGemini({
            model: used, level: "LOW", ms: Math.min(timeLeft() - 1500, 24000),
            schema: object({
              checks: {
                type: "ARRAY",
                items: object({
                  fix: { type: "INTEGER" },
                  frame: { type: "INTEGER" },
                  seen: text,
                  verdict: choice("confirmed", "unclear", "wrong"),
                  box_2d: box
                })
              }
            }),
            contents: [...parts, { text:
              "DOUBLE-CHECK. Do not write a new analysis. Another coach made the claims below about these frames (" +
              String(parsed.action || "").slice(0, 160) + "). Test each one as a careful, independent reviewer.\n" +
              fixes.map((f, i) => `${i + 1}. [frame ${f.frame}, ${f.bodyPart}] ${f.issue} Evidence given: ${f.evidence}`).join("\n").slice(0, 5000) +
              "\nFor each claim, in this order. " +
              "frame: the given number may be off by one or two, so compare that picture with the ones just before and after it, and give the number printed on the one that shows the claim best. " +
              "seen: one sentence of at most 25 words, speaking to the athlete as you, saying what that body part is doing in exactly that picture. Describe only what is visible there. " +
              "verdict: confirmed if that picture shows it and it is a real fault or a useful refinement at that moment. " +
              "wrong only if the pictures clearly show otherwise, it is the wrong side or body part, or it is correct technique for that phase. " +
              "unclear if it is hidden, blurred or the angle cannot show it. " +
              "box_2d: a tight box around the body part in that picture."
            }]
          });
          const verdicts = new Map((Array.isArray(review.checks) ? review.checks : []).map((c) => [c?.fix, c]));
          fixes = fixes.filter((f, i) => {
            const check = verdicts.get(i + 1);
            if (!check) return true;
            if (check.verdict === "wrong") { removed++; return false; }
            if (check.verdict === "unclear") f.confidence = "low";
            if (check.verdict === "confirmed" && validFrame(check.frame)) {
              const moved = check.frame !== f.frame;
              const old = { x: f.x, y: f.y, w: f.w, h: f.h };
              f.frame = check.frame;
              // The words under a frame must describe that same frame.
              if (word(check.seen)) f.evidence = check.seen.trim().slice(0, 300);
              placeBox(f, check.box_2d);
              if (f.x === null && !moved) Object.assign(f, old);
            }
            return true;
          });
        } catch (error) {
          console.warn("Double-check skipped:", error.message);
        }
      }

      // Too few solid fixes left: take one more look for different things.
      if (fixes.filter(usable).length < 3 && timeLeft() > 8000) {
        try {
          const extra = await callGemini({
            model: used, level: "LOW", ms: Math.min(timeLeft() - 1500, 24000),
            schema: object({ fixes: fixesSchema }),
            contents: [...parts, { text:
              "SECOND LOOK. The action is: " + String(parsed.action || "").slice(0, 200) + ". Already covered: " +
              already() + ". " +
              "Find 3 different things this athlete could improve, in body parts or phases not covered above. " +
              "Small refinements are fine. Follow every rule, and use low confidence for anything you cannot clearly see. Return only the new fixes."
            }]
          });
          const known = new Set(found.map((f) => word(f.issue)));
          fixes.push(...prepare(extra.fixes).filter((f) => !known.has(word(f.issue)) && known.add(word(f.issue))));
        } catch (error) {
          console.warn("Second look skipped:", error.message);
        }
      }

      // Still fewer than 3: use the spare ideas, marked as unsure because nobody double-checked them.
      if (fixes.length < 3) {
        const spare = await Promise.race([
          spareReady, new Promise((done) => setTimeout(done, Math.max(0, timeLeft() - 500), []))
        ]);
        const known = new Set([...found, ...fixes].flatMap((f) => [word(f.issue), word(f.area)]));
        for (const f of spare) {
          if (fixes.length >= 3) break;
          if (known.has(word(f.issue)) || known.has(word(f.area))) continue;
          known.add(word(f.issue)).add(word(f.area));
          f.confidence = "low";
          fixes.push(f);
        }
      }

      // Last resort, so there are always 3: honest "sharpen this next" cards from the parts it reviewed.
      if (fixes.length < 3) {
        const covered = new Set(fixes.map((f) => word(f.area)));
        const review = (Array.isArray(parsed.componentReview) ? parsed.componentReview : [])
          .filter((c) => word(c?.component) && c.status === "sound");
        const names = [
          ...review,
          ...(Array.isArray(parsed.keyComponents) ? parsed.keyComponents : []).map((component) => ({ component })),
          { component: "Balance" }, { component: "Timing" }, { component: "Finish" }
        ];
        for (const c of names) {
          if (fixes.length >= 3) break;
          const area = String(c.component || "").trim().slice(0, 60);
          if (!area || covered.has(word(area))) continue;
          covered.add(word(area));
          fixes.push({
            area, bodyPart: "other", x: null, y: null, visibility: "clear", confidence: "low",
            frame: validFrame(c.frame) ? c.frame : Math.ceil(images.length / 2),
            evidence: word(c.observation) ? c.observation.trim() : "No clear mistake was visible here.",
            issue: "No clear mistake here. This is the next thing to sharpen.",
            criterion: "Good technique looks the same on every try.",
            fix: "On your next few tries, think about only this one thing.",
            drill: "Do 10 slow reps with full control, then 5 at normal speed.",
            componentImportance: "supporting", faultSize: "minor"
          });
        }
      }

      const weights = {
        setup: 20,
        execution: 40,
        control: 25,
        finish: 15
      };

      let total = 0;
      let weight = 0;

      for (const [key, w] of Object.entries(weights)) {
        const v = parsed.rubric?.[key];

        if (
          typeof v === "number" &&
          Number.isFinite(v) &&
          v >= 0 &&
          v <= 100
        ) {
          total += v * w;
          weight += w;
        }
      }

      if (
        !weight ||
        typeof parsed.action !== "string" ||
        typeof parsed.summary !== "string"
      ) {
        await releaseFailedAnalysis();

        return respond({
          error: "Incomplete technique assessment. Try a clearer clip."
        }, 502);
      }

      parsed.score = Math.round(total / weight);

      // Keep the movement breakdown in the order it happened, one entry per frame.
      const seenPhases = new Set();
      parsed.phases = (Array.isArray(parsed.phases) ? parsed.phases : [])
        .filter((x) => x && validFrame(x.frame) && !seenPhases.has(x.frame) && seenPhases.add(x.frame))
        .sort((x, y) => x.frame - y.frame);

      // Priority comes from how much the component matters, then how big the fault is.
      const importanceRank = { primary: 3, secondary: 2, supporting: 1 };
      const faultRank = { major: 3, moderate: 2, minor: 1 };
      const priority = (f) =>
        (importanceRank[f.componentImportance] || 1) * 10 + (faultRank[f.faultSize] || 1);
      for (const f of fixes) {
        const p = priority(f);
        f.severity = p >= 32 ? "high" : p >= 22 ? "medium" : "low";
        f.timestamp = frameTimes[f.frame - 1];
      }
      fixes.sort((a, b) => priority(b) - priority(a));

      // Show the solid ones. If there are fewer than 3, add unsure ones, labelled as unsure.
      const solid = fixes.filter(usable).slice(0, 5);
      const unsure = fixes.filter((f) => !usable(f)).slice(0, Math.max(0, 3 - solid.length));
      for (const f of unsure) {
        f.confidence = "low";
        f.severity = "low";
        if (f.visibility !== "clear") { f.x = null; f.y = null; f.bodyPart = "other"; }
      }
      parsed.fixes = [...solid, ...unsure];

      // Place the circles. This runs last, when every fix already has its frame, and it can never change a frame.
      // Everything from the body tracker is used only here, so it cannot distract the AI while it picks frames.
      const pair = (name) => ["left_" + name, "right_" + name];
      const allParts = ["head", "neck", "chest", "upper_back", "lower_back", "torso", "hips",
        ...["shoulder", "upper_arm", "elbow", "forearm", "wrist", "hand", "hip", "thigh", "knee", "shin", "ankle", "foot"].flatMap(pair), "other"];
      const tracked = (f) => {
        const note = Array.isArray(body.trackNotes) ? body.trackNotes[f.frame - 1] : "";
        return typeof note === "string" && note ? " Body tracker: " + note.replace(/\s+/g, " ").trim().slice(0, 700) + "." : "";
      };
      const circled = parsed.fixes.filter((f) => f.bodyPart !== "other" || f.x !== null);
      let placed = 0;
      if (circled.length && timeLeft() > 5000) {
        try {
          const answer = await callGemini({
            model: lite, level: "MEDIUM", ms: Math.min(timeLeft() - 1500, 9000),
            schema: object({
              places: {
                type: "ARRAY",
                items: object({
                  item: { type: "INTEGER" }, where: text, bodyPart: choice(...allParts),
                  visible: { type: "BOOLEAN" }, box_2d: box, contradicted: { type: "BOOLEAN" }
                })
              }
            }),
            contents: [
              { text: "PLACE THE CIRCLES. Below are " + circled.length + " items. Each has one coaching note and one picture. Find the exact spot in that picture where the athlete should look." },
              ...circled.flatMap((f, i) => [
                { text: `Item ${i + 1}. Body part: ${String(f.bodyPart).replace(/_/g, " ")}. Note: ${f.issue} What was seen: ${f.evidence}`.slice(0, 900) + tracked(f) + ` Picture for item ${i + 1}:` },
                parts[f.frame * 2]
              ]),
              { text:
                "For each item, in order. where: find the athlete, then follow the body to that part, and say in at most 15 words what is right next to it. " +
                "Body tracker notes give joint angles (180 is fully straight) and joint places as y,x on a 0-1000 scale. L and R are the athlete's own left and right. They can be a little off, so look for yourself. " +
                "bodyPart: the exact part the note is about, as small as possible, with the correct side. Seen from behind, the athlete's left is on the left of the picture; facing the camera, it is on the right. " +
                "visible: false if that part is hidden, cut off or too blurred to find. " +
                "box_2d: a tight box around only that body part, centered on the spot the note is about, as [ymin, xmin, ymax, xmax] on a 0-1000 scale of that item's own picture. For a knee, box the knee and not the leg. " +
                "contradicted: true only if the joint angles and the picture both clearly show the opposite of the note, like a note about a straight knee when that knee is plainly bent."
              }
            ]
          });
          const flip = (part) => String(part).replace(/^(left|right)_/, (_, side) => (side === "left" ? "right_" : "left_"));
          const done = new Set();
          for (const p of Array.isArray(answer.places) ? answer.places : []) {
            const f = circled[p?.item - 1];
            if (!f || done.has(f) || p.visible === false) continue;
            done.add(f);
            const first = { x: f.x, y: f.y, w: f.w, h: f.h };
            // Keep the first place as a second opinion. The page compares both with the body tracker.
            if (!placeBox(f, p.box_2d)) { Object.assign(f, first); continue; }
            placed++;
            if (first.x !== null) f.alt = first;
            // Same body part, other side: turn left and right around everywhere in this fix.
            if (p.bodyPart !== f.bodyPart && p.bodyPart === flip(f.bodyPart)) {
              for (const key of ["area", "issue", "evidence", "fix", "drill", "criterion"]) f[key] = swapSides(f[key]);
            }
            if (allParts.includes(p.bodyPart) && p.bodyPart !== "other") f.bodyPart = p.bodyPart;
            if (p.contradicted === true) f.confidence = "low";
          }
        } catch (error) {
          console.warn("Circle placing skipped:", error.message);
        }
      }

      console.info("[AthleScan fix audit]", JSON.stringify({
        model: used,
        view: parsed.cameraView,
        found: found.length,
        removedByDoubleCheck: removed,
        phases: Array.isArray(parsed.phases) ? parsed.phases.length : 0,
        solid: solid.length,
        unsure: unsure.length,
        placed,
        circles: parsed.fixes.filter((f) => f.x !== null).length,
        reviewed: (Array.isArray(parsed.componentReview) ? parsed.componentReview : [])
          .map((c) => `${c?.component}: ${c?.status}`),
        secondsLeft: Math.round(timeLeft() / 1000)
      }));

      // Working notes for the AI; not shown to users or saved.
      delete parsed.componentReview;
      delete parsed.cameraView;
      delete parsed.assessable;
      delete parsed.problem;

      const args = {
        p_reservation_id: reservationId,
        p_user_id: userId,
        p_sport: sport,
        // alt is only for drawing the circle, so it is not saved.
        p_result: { ...parsed, fixes: parsed.fixes.map(({ alt, ...fix }) => fix) }
      };

      finalizationStarted = true;
      let saved = false;

      for (let i = 0; i < 2; i++) {
        try {
          saved = await rpc("athlescan_v2_finalize", args);
          break;
        } catch (e) {
          console.error("Finalize attempt", e.message);
        }
      }

      if (saved !== true) {
        saved = await historyExists();
      }

      if (saved !== true) {
        return respond({
          error: "Could not confirm analysis storage. Check your dashboard before retrying."
        }, 502);
      }

      return respond({
        result: parsed,
        completed: true,
        historySaved: true
      });
    }

    return respond({
      result: parsed
    }, 200);

  } catch (error) {
    console.error("Gemini request failed:", error);

    await releaseFailedAnalysis();

    return respond({
      error: "Could not connect to Gemini. Please try again."
    }, 502);
  }
}

function json(data, statusCode = 200, cookie = null) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  };

  if (cookie) {
    headers["Set-Cookie"] = cookie;
  }

  return new Response(JSON.stringify(data), {
    status: statusCode,
    headers
  });
}

async function verifyFirebaseToken(token, projectId) {
  const pieces = token.split(".");

  if (pieces.length !== 3) {
    throw Error("Invalid JWT format");
  }

  const decode = (str) => JSON.parse(
    new TextDecoder().decode(
      Uint8Array.from(
        atob(str.replace(/-/g, "+").replace(/_/g, "/")),
        c => c.charCodeAt(0)
      )
    )
  );

  const header = decode(pieces[0]);
  const claims = decode(pieces[1]);
  const now = Math.floor(Date.now() / 1000);

  if (
    header.alg !== "RS256" ||
    !header.kid ||
    claims.aud !== projectId ||
    claims.iss !== "https://securetoken.google.com/" + projectId ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    claims.sub.length > 128 ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= now ||
    !Number.isFinite(claims.iat) ||
    claims.iat > now + 60 ||
    !Number.isFinite(claims.auth_time) ||
    claims.auth_time > now + 60
  ) {
    throw Error("Invalid Firebase token claims");
  }

  const response = await fetch(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
  );

  if (!response.ok) {
    throw Error("Could not retrieve Firebase signing keys");
  }

  const { keys } = await response.json();

  const jwk = keys.find(
    k => k.kid === header.kid && k.kty === "RSA"
  );

  if (!jwk) {
    throw Error("Unknown Firebase signing key");
  }

  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256"
    },
    false,
    ["verify"]
  );

  const fromBase64url = s => Uint8Array.from(
    atob(s.replace(/-/g, "+").replace(/_/g, "/")),
    c => c.charCodeAt(0)
  );

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    fromBase64url(pieces[2]),
    new TextEncoder().encode(pieces[0] + "." + pieces[1])
  );

  if (!valid) {
    throw Error("Invalid Firebase signature");
  }

  return {
    uid: claims.sub,
    email: claims.email || null
  };
}

async function guestHmac(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    {
      name: "HMAC",
      hash: "SHA-256"
    },
    false,
    ["sign"]
  );

  const bytes = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(value)
    )
  );

  return Array.from(
    bytes,
    b => b.toString(16).padStart(2, "0")
  ).join("");
}

async function signGuestCookie(id, secret) {
  return id + "." + await guestHmac(id, secret);
}

async function verifyGuestCookie(value, secret) {
  const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{64})$/i.exec(value);

  if (!m) return null;

  const expected = await guestHmac(m[1], secret);

  let difference = 0;

  for (let i = 0; i < 64; i++) {
    difference |= expected.charCodeAt(i) ^ m[2].charCodeAt(i);
  }

  return difference === 0 ? m[1] : null;
}
