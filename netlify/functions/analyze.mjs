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

  const { task, prompt, images, frameTimes, frameNotes, framesStamped, reservationId, rating, sport, result } = body || {};
  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const firebaseProject = "athlescan-auth";

  if (!supabaseUrl || !serviceKey) {
    return json({ error: "Supabase is not configured in Netlify." }, 500);
  }

  if (!["status", "reserve", "analyze", "plan", "feedback", "cancel", "finalize", "history", "delete",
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
        const days = (Array.isArray(body.plan?.days) ? body.plan.days : []).slice(0, 7).map((d) => ({
          focus: str(d?.focus, 40),
          title: str(d?.title, 80) || str(d?.focus, 80),
          why: str(d?.why, 240),
          fix: Number.isInteger(d?.fix) && d.fix > 0 && d.fix < 6 ? d.fix : 0,
          drills: (Array.isArray(d?.drills) ? d.drills : []).slice(0, 5).map((k) => ({
            name: str(k?.name, 80),
            how: str(k?.how, 400),
            reps: str(k?.reps, 40),
            sets: Math.min(5, Math.max(1, Math.round(Number(k?.sets)) || 1))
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
            plan: { days, tip: str(body.plan.tip, 300) },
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
      const released = await updateReservation("athlescan_v2_cancel");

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

  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    await releaseFailedAnalysis();

    return respond({
      error: "The AI service is not configured yet. Ask the site administrator to add GEMINI_API_KEY in Netlify."
    }, 500);
  }

  const parts = [{ text: prompt.slice(0, 18000) }];

  if (task === "analyze") {
    parts.push({ text:
      "PRIORITY RULES (these override earlier ranking instructions). After identifying the exact action, fill keyComponents with its technique components, ordered from most to least important for performing that action well (propulsion, power, accuracy, balance or whatever decides success in this sport). " +
      "Judge this for the specific action and variation, not the sport in general. For each fix, set componentImportance to primary (a main driver of success), secondary (clearly helps) or supporting (refinement), consistent with keyComponents. " +
      "Set faultSize to major, moderate or minor according to how far the visible technique is from sound form. Importance describes the body part or phase for this action, not how easy the fault is to see. " +
      "Check the primary components first, but never report a fault without clear visible evidence. " +
      "COVERAGE RULES. Before writing fixes, fill componentReview with 5 to 8 separate checks covering the key components plus stance and base, posture, head and eyes, arms and hands, hips and trunk, legs and feet, timing, balance and finish where they apply to this action. " +
      "For each check, look across all frames, name the clearest frame, and set status to sound, fault or not_visible. A small but visible departure from good form counts as a fault. " +
      "Then write one fix for every check marked fault, and add the next most useful refinements until you have 3 to 5. Most clips from developing athletes have 3 to 5 things worth improving, so do not stop at the most obvious one. Include moderate and minor refinements as well as major faults, and rate their faultSize honestly. " +
      "Medium confidence is acceptable when the evidence is visible in the frame. Keep each fix distinct: do not split one problem into several or repeat it in different words. " +
      "Use confidence honestly: high or medium only for something you can actually see in the frame, and low for anything you are unsure of or adding only to fill the list. Low-confidence entries are only used as a backup and are labelled as unsure, so never raise the confidence of one. " +
      "Always return at least 3 different fixes and at most 5. Give 4 or 5 whenever the frames support it. If the technique is strong, use small refinements that would make it even better. " +
      "Earlier instructions to return fewer fixes do not apply; use low confidence instead. " +
      "Keep each text field to one or two short sentences. " +
      "FRAME RULES. " +
      (framesStamped === true
        ? "Each image has its frame number printed in a black box in the top-left corner, such as F7. That printed number is the only correct frame number. The box is a label, not part of the scene. "
        : "The frame number is the one in the text label directly before each image. ") +
      "For each fix, describe the fault first, then list in candidateFrames every frame where it is visible, then set frame to the single one that shows it most clearly: the affected body part unobstructed, in focus, and at the moment in the movement when the fault happens. " +
      "Look at that exact image again before answering. The evidence, timestamp, x and y must all describe that same image. Do not default to the first or middle frame, and do not reuse one frame for several fixes unless it really is the clearest for each. " +
      "In phases, include exactly one entry for every frame, in increasing order. Describe only what the athlete is doing in that image, in one plain sentence of at most 20 words, and say what changed from the frame before instead of repeating the same description."
    });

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
      parts.push({ text: `Frame ${i + 1} at ${frameTimes[i]} seconds${note ? ". " + note : ""}` });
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

      if (await updateReservation("athlescan_v2_claim") !== true) {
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

  try {
    // Retry only overload responses; preserve the same analysis reservation.
    const primary = "gemini-3.5-flash-lite";

    const fallback =
      process.env.GEMINI_FALLBACK_MODEL ||
      "gemini-3-flash-preview";

    const models = [primary, primary, fallback];
    const deadline = Date.now() + 25000;

    let upstream;
    let analysisSchema;

    for (let attempt = 0; attempt < models.length; attempt++) {
      const model = models[attempt];

      if (attempt > 0) {
        if (Date.now() + 3000 >= deadline) break;

        await new Promise(resolve =>
          setTimeout(resolve, attempt === 1 ? 2000 : 500)
        );
      }

      const remaining = deadline - Date.now();

      if (remaining <= 0) break;

      try {
        const response = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/" +
          encodeURIComponent(model) +
          ":generateContent",
          {
            method: "POST",
            signal: AbortSignal.timeout(remaining),
            headers: {
              "x-goog-api-key": apiKey,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              contents: [
                {
                  role: "user",
                  parts
                }
              ],
              generationConfig: {
                thinkingConfig: {
                  thinkingLevel: task === "analyze" ? "MEDIUM" : "LOW"
                },
                maxOutputTokens: task === "plan" ? 4096 : 8192,
                responseMimeType: "application/json",
...(task === "analyze" ? {
  responseSchema: analysisSchema = {
    type: "OBJECT",
    propertyOrdering: [
      "instrument", "action", "keyComponents", "summary", "score",
      "rubric", "strengths", "phases", "componentReview", "fixes"
    ],
    required: [
      "keyComponents", "componentReview",
      "instrument", "action", "summary", "score",
      "rubric", "strengths", "phases", "fixes"
    ],
    properties: {
      instrument: { type: "STRING" },
      action: { type: "STRING" },
      keyComponents: { type: "ARRAY", items: { type: "STRING" } },
      summary: { type: "STRING" },
      score: { type: "NUMBER" },
      rubric: {
        type: "OBJECT",
        required: ["setup", "execution", "control", "finish"],
        properties: {
          setup: { type: "NUMBER" },
          execution: { type: "NUMBER" },
          control: { type: "NUMBER" },
          finish: { type: "NUMBER" }
        }
      },
      strengths: {
        type: "ARRAY",
        items: { type: "STRING" }
      },
      phases: {
        type: "ARRAY",
        minItems: Array.isArray(images) ? images.length : 1,
        items: {
          type: "OBJECT",
          required: [
            "frame", "phase", "observation", "confidence"
          ],
          properties: {
            frame: { type: "INTEGER" },
            phase: { type: "STRING" },
            observation: { type: "STRING" },
            confidence: { type: "STRING" }
          }
        }
      },
      componentReview: {
        type: "ARRAY",
        minItems: 6,
        maxItems: 8,
        items: {
          type: "OBJECT",
          propertyOrdering: ["component", "frame", "observation", "status"],
          required: ["component", "frame", "observation", "status"],
          properties: {
            component: { type: "STRING" },
            frame: { type: "INTEGER" },
            observation: { type: "STRING" },
            status: { type: "STRING", enum: ["sound", "fault", "not_visible"] }
          }
        }
      },
      fixes: {
        type: "ARRAY",
        minItems: 3,
        maxItems: 5,
        items: {
          type: "OBJECT",
          // Describe the fault first and choose its frame afterwards.
          propertyOrdering: [
            "area", "issue", "evidence", "bodyPart", "candidateFrames",
            "frame", "timestamp", "visibility", "x", "y",
            "criterion", "fix", "drill", "componentImportance",
            "faultSize", "severity", "confidence"
          ],
          required: [
            "candidateFrames",
            "frame", "timestamp", "evidence",
            "visibility", "x", "y", "area",
            "issue", "criterion", "fix", "drill", "bodyPart", "componentImportance", "faultSize",
            "severity", "confidence"
          ],
          properties: {
            candidateFrames: { type: "ARRAY", items: { type: "INTEGER" } },
            frame: { type: "INTEGER" },
            timestamp: { type: "STRING" },
            evidence: { type: "STRING" },
            visibility: { type: "STRING", enum: ["clear", "uncertain"] },
            x: {
              type: "NUMBER",
              nullable: true,
              minimum: 0,
              maximum: 1
            },
            y: {
              type: "NUMBER",
              nullable: true,
              minimum: 0,
              maximum: 1
            },
            area: { type: "STRING" },
            bodyPart: {
              type: "STRING",
              enum: ["head", "left_shoulder", "right_shoulder", "left_elbow", "right_elbow",
                "left_wrist", "right_wrist", "left_hip", "right_hip", "hips", "torso",
                "left_knee", "right_knee", "left_ankle", "right_ankle",
                "left_foot", "right_foot", "other"]
            },
            issue: { type: "STRING" },
            criterion: { type: "STRING" },
            fix: { type: "STRING" },
            drill: { type: "STRING" },
            componentImportance: { type: "STRING", enum: ["primary", "secondary", "supporting"] },
            faultSize: { type: "STRING", enum: ["major", "moderate", "minor"] },
            severity: { type: "STRING", enum: ["high", "medium", "low"] },
            confidence: { type: "STRING", enum: ["high", "medium", "low"] }
          }
        }
      }
    }
  }
} : {})
              }
            })
          }
        );

        // Preserve the original overload error if the fallback is unavailable
        // or not enabled for this API key.
        if (
          attempt === 2 &&
          !response.ok &&
          upstream?.status === 503
        ) {
          console.warn(
            "Gemini fallback failed:",
            model,
            response.status
          );

          await response.body?.cancel();
          break;
        }

        if (upstream) {
          await upstream.body?.cancel();
        }

        upstream = response;

        if (response.status !== 503) break;

        console.warn(
          "Gemini overload:",
          model,
          "attempt",
          attempt + 1
        );

      } catch (error) {
        if (!upstream) throw error;

        console.warn(
          "Gemini retry failed:",
          model,
          error.message
        );

        break;
      }
    }

    if (!upstream) {
      throw Error("Gemini request deadline exceeded");
    }

    const result = await upstream.json().catch(() => null);

    if (!upstream.ok) {
      await releaseFailedAnalysis();

      console.error("Gemini API error:", result);

      if (upstream.status === 503) {
        return respond({
          error: "Server is currently experiencing high demand. Please try again later."
        }, 503);
      }

      return respond({
        error: "Gemini returned an error. Please try again later or ask the site administrator to check the Netlify function logs."
      }, 502);
    }

    const text = result?.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();

    if (!text) {
      await releaseFailedAnalysis();

      console.error(
        "Gemini returned no text:",
        result?.promptFeedback ||
        result?.candidates?.[0]?.finishReason
      );

      return respond({
        error: "Gemini returned an empty response. Please try again."
      }, 502);
    }

    let parsed;

    try {
      parsed = JSON.parse(text);

    } catch {
      await releaseFailedAnalysis();

      console.error(
        "Gemini response was not valid JSON:",
        text.slice(0, 500)
      );

      return respond({
        error: "The AI response could not be read. Please try again."
      }, 502);
    }

    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length === 0
    ) {
      await releaseFailedAnalysis();

      return respond({
        error: "Gemini returned an incomplete analysis. Please try again."
      }, 502);
    }

    if (task === "analyze") {
      parsed.fixes = Array.isArray(parsed.fixes) ? parsed.fixes : [];
      const word = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
      const usable = (f) =>
        f && ["high", "medium"].includes(word(f.confidence)) &&
        word(f.visibility) === "clear" && word(f.evidence);

      // Too few solid fixes: have the AI take one more look while there is time.
      const firstLook = parsed.fixes.filter(usable);
      if (firstLook.length < 3 && analysisSchema && deadline - Date.now() > 7000) {
        try {
          const again = await fetch(
            "https://generativelanguage.googleapis.com/v1beta/models/" +
            encodeURIComponent(primary) + ":generateContent",
            {
              method: "POST",
              signal: AbortSignal.timeout(deadline - Date.now() - 1000),
              headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
              body: JSON.stringify({
                contents: [{
                  role: "user",
                  parts: [...parts, {
                    text:
                      "SECOND LOOK. The action is: " + String(parsed.action || "").slice(0, 200) + ". " +
                      "These faults were already found: " +
                      (firstLook.map((f) => `${f.area}: ${f.issue}`).join("; ").slice(0, 1200) || "none") + ". " +
                      "Go through the frames again and find different things this athlete could improve that are not in that list. " +
                      "Look at body parts and phases the list does not mention, including smaller refinements. " +
                      "Follow every rule above. Use low confidence for anything you cannot clearly see. Return only the new fixes."
                  }]
                }],
                generationConfig: {
                  thinkingConfig: { thinkingLevel: "LOW" },
                  maxOutputTokens: 4096,
                  responseMimeType: "application/json",
                  responseSchema: {
                    type: "OBJECT",
                    required: ["fixes"],
                    properties: { fixes: analysisSchema.properties.fixes }
                  }
                }
              })
            }
          );

          if (!again.ok) throw Error("status " + again.status);
          const extra = JSON.parse(
            ((await again.json())?.candidates?.[0]?.content?.parts || [])
              .map((x) => x.text || "").join("")
          );
          const known = new Set(firstLook.map((f) => word(f.issue)));
          const added = (Array.isArray(extra?.fixes) ? extra.fixes : [])
            .filter((f) => f && word(f.issue) && !known.has(word(f.issue)) && known.add(word(f.issue)));
          parsed.fixes.push(...added);
          console.info("[AthleScan second look]", JSON.stringify({
            before: firstLook.length,
            added: added.filter(usable).length,
            unsure: added.filter((f) => !usable(f)).length
          }));
        } catch (error) {
          console.warn("Second look skipped:", error.message);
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

      const rawFixes = Array.isArray(parsed.fixes) ? parsed.fixes : [];
      for (const f of rawFixes) {
  if (!f || typeof f !== "object") continue;

  const validX =
    Number.isFinite(f.x) && f.x >= 0 && f.x <= 1;

  const validY =
    Number.isFinite(f.y) && f.y >= 0 && f.y <= 1;

  if (!validX || !validY) {
    console.warn("[AthleScan incomplete coordinate pair]", {
      frame: f.frame,
      validX,
      validY
    });

    f.x = null;
    f.y = null;
  }
}
      const fixDiagnostics = [];

      // Frame number, timestamp and candidate list should all point to one image.
      // When they disagree, settle it only if two of the three agree.
      const validFrame = (n) => Number.isInteger(n) && n >= 1 && n <= images.length;
      function assignFrame(f) {
        const sent = parseFloat(f.timestamp);
        const listed = (Array.isArray(f.candidateFrames) ? f.candidateFrames : []).filter(validFrame);
        delete f.candidateFrames;

        let byTime = null;
        if (Number.isFinite(sent)) {
          let gap = 0.03;
          frameTimes.forEach((t, i) => {
            const d = Math.abs(Number(t) - sent);
            if (d < gap) { gap = d; byTime = i + 1; }
          });
        }

        const original = f.frame;
        let circleSafe = true;
        if (!validFrame(f.frame)) {
          if (byTime && (!listed.length || listed.includes(byTime))) f.frame = byTime;
        } else if (byTime && byTime !== f.frame) {
          const frameListed = listed.includes(f.frame);
          const timeListed = listed.includes(byTime);
          if (timeListed && !frameListed) f.frame = byTime;
          else if (frameListed === timeListed) circleSafe = false;
        }

        if (!validFrame(f.frame)) return;
        if (!circleSafe) { f.x = null; f.y = null; f.bodyPart = "other"; }
        if (original !== f.frame || !circleSafe) {
          console.info("[AthleScan frame check]", JSON.stringify({
            original, timestamp: f.timestamp, listed, used: f.frame, circle: circleSafe
          }));
        }
        f.timestamp = frameTimes[f.frame - 1];
      }

      // Keep the movement breakdown in the order it happened, one entry per frame.
      const seenPhases = new Set();
      parsed.phases = (Array.isArray(parsed.phases) ? parsed.phases : [])
        .filter((x) => x && validFrame(x.frame) && !seenPhases.has(x.frame) && seenPhases.add(x.frame))
        .sort((x, y) => x.frame - y.frame);

      // Priority comes from how much the component matters, then how big the fault is.
      const importanceRank = { primary: 3, secondary: 2, supporting: 1 };
      const faultRank = { major: 3, moderate: 2, minor: 1 };
      const priority = (f) =>
        (importanceRank[f?.componentImportance] || 0) * 10 + (faultRank[f?.faultSize] || 0);
      for (const f of rawFixes) {
        const p = priority(f);
        if (p >= 10) f.severity = p >= 32 ? "high" : p >= 22 ? "medium" : "low";
      }
      rawFixes.sort((a, b) => priority(b) - priority(a));
      // Accept harmless wording differences such as "High" or "1.23s".
      for (const f of rawFixes) {
        if (!f || typeof f !== "object") continue;
        for (const key of ["confidence", "visibility", "severity"]) {
          if (typeof f[key] === "string") f[key] = f[key].trim().toLowerCase();
        }
        assignFrame(f);
      }
      const coordinateStatus = (value) => {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (typeof value !== "number") return "invalid_type";
  if (!Number.isFinite(value)) return "non_finite";
  if (value < 0 || value > 1) return "out_of_range";
  return "valid";
};

console.info("[AthleScan circle audit]", JSON.stringify(
  rawFixes.map((f, index) => ({
    fix: index + 1,
    frame: f?.frame,
    area: f?.area,
    confidence: f?.confidence,
    x: f?.x,
    y: f?.y,
    xStatus: coordinateStatus(f?.x),
    yStatus: coordinateStatus(f?.y),
    renderable:
      coordinateStatus(f?.x) === "valid" &&
      coordinateStatus(f?.y) === "valid"
  }))
));
      parsed.fixes = (
        Array.isArray(parsed.fixes)
          ? parsed.fixes
          : []
      ).filter((f, index) => {
        const reasons = [];
        if (!f || !Number.isInteger(f.frame) || f.frame < 1 || f.frame > images.length) reasons.push("invalid_frame");
        if (!["high", "medium"].includes(f?.confidence)) reasons.push("confidence");
        if (f?.visibility !== "clear") reasons.push("visibility");
        if (typeof f?.evidence !== "string" || !f.evidence.trim()) reasons.push("missing_evidence");
        if (!f || !["string", "number"].includes(typeof f.timestamp) || !String(f.timestamp).trim() || Number(f.timestamp) !== Number(frameTimes[f.frame - 1])) reasons.push("timestamp_mismatch");
        if (reasons.length) fixDiagnostics.push({ index: index + 1, reasons });
        return (
        f &&
        Number.isInteger(f.frame) &&
        f.frame >= 1 &&
        f.frame <= images.length &&
        ["high", "medium"].includes(f.confidence) &&
        f.visibility === "clear" &&
        typeof f.evidence === "string" && f.evidence.trim().length > 0 &&
        (typeof f.timestamp === "string" || typeof f.timestamp === "number") &&
        String(f.timestamp).trim() !== "" &&
        Number(f.timestamp) === Number(frameTimes[f.frame - 1])
        );
      }).slice(0, 5);

      // Always give at least 3. Backups are marked low confidence and low priority.
      const backups = [];
      if (parsed.fixes.length < 3 && parsed.score > 0) {
        const text = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
        const shownIssues = new Set(parsed.fixes.map((f) => text(f.issue)));
        for (const f of rawFixes) {
          if (parsed.fixes.length + backups.length >= 3) break;
          if (!f || !validFrame(f.frame) || !text(f.issue) || !text(f.fix) || !text(f.evidence)) continue;
          if (shownIssues.has(text(f.issue))) continue;
          shownIssues.add(text(f.issue));
          f.confidence = "low";
          f.severity = "low";
          if (f.visibility !== "clear") { f.x = null; f.y = null; f.bodyPart = "other"; }
          backups.push(f);
        }
        parsed.fixes.push(...backups);
      }
      console.info("[AthleScan fix audit]", JSON.stringify({
        generated: rawFixes.length,
        reviewed: Array.isArray(parsed.componentReview)
          ? parsed.componentReview.map((c) => `${c?.component}: ${c?.status}`)
          : [],
        accepted: parsed.fixes.length - backups.length,
        backups: backups.length,
        rejected: fixDiagnostics,
        capped: Math.max(0, rawFixes.length - fixDiagnostics.length - 5)
      }));

      // Working notes for the AI; not shown to users or saved.
      delete parsed.componentReview;

      const args = {
        p_reservation_id: reservationId,
        p_user_id: userId,
        p_sport: sport,
        p_result: parsed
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
};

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
