const CONFIG = {
  SUPABASE_URL: "https://pbffjuqifadnqdddeqwc.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_64rcnA_hORGgec-u-JEKHQ_3kDlGiTV",
  GOOGLE_CLIENT_ID: "383565719071-otmjg01viggma9e4496r66tmj5u1g7cq.apps.googleusercontent.com"
};

const EDGE_URL = CONFIG.SUPABASE_URL + "/functions/v1/telegram-bot";
const MAX_CHARS = 10000;
const FAST_VOICES = [
  { id: "hi-IN-SwaraNeural", label: "Hindi - Swara (Female)" },
  { id: "hi-IN-MadhurNeural", label: "Hindi - Madhur (Male)" },
  { id: "en-IN-NeerjaNeural", label: "English IN - Neerja (Female)" },
  { id: "en-IN-PrabhatNeural", label: "English IN - Prabhat (Male)" },
  { id: "en-US-JennyNeural", label: "English US - Jenny (Female)" },
  { id: "en-US-GuyNeural", label: "English US - Guy (Male)" },
  { id: "en-US-AriaNeural", label: "English US - Aria (Female)" },
  { id: "en-US-AndrewNeural", label: "English US - Andrew (Male)" }
];
const FAST_SPEEDS = [
  { id: "-20%", label: "0.8x (-20%)" },
  { id: "-10%", label: "0.9x (-10%)" },
  { id: "+0%", label: "1.0x Normal (+0%)" },
  { id: "+15%", label: "1.15x (+15%)" },
  { id: "+30%", label: "1.3x (+30%)" }
];

const sb = window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);

let currentSession = null;
let currentProfile = null;
let currentMode = "fast";
let elState = { active: false, account_name: "Checking...", remaining: 0, limit: 0, voices: [] };
let avatarBlob = null;
let pollTimer = null;
let userCheckTimer = null;
let abortCtrl = null;
let isGenerating = false;
let currentAudioUrl = "";
let handlingAuth = false;

const $ = (id) => document.getElementById(id);

function showToast(msg, type = "info") {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.className = "toast show " + type;
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("show"), 4000);
}

function showView(viewId) {
  ["viewAuth", "viewComplete", "viewPending", "viewBlocked", "viewStudio", "viewReset"].forEach((id) => {
    const el = $(id);
    if (el) el.classList.toggle("hidden", id !== viewId);
  });
}

async function edgeCall(payload, withAuth = false) {
  const headers = { "Content-Type": "application/json", apikey: CONFIG.SUPABASE_ANON_KEY };
  if (withAuth && currentSession?.access_token) {
    headers.Authorization = "Bearer " + currentSession.access_token;
  }
  return await fetch(EDGE_URL, { method: "POST", headers, body: JSON.stringify(payload) });
}

async function loadSiteInfo() {
  try {
    const { data } = await sb.from("site_settings").select("key,value").in("key", ["telegram_url", "announcement_text", "bot_logo_url"]);
    const m = Object.fromEntries((data || []).map((r) => [r.key, r.value || ""]));
    let notice = m.announcement_text || "";
    let tgUrl = m.telegram_url || "";
    let logoUrl = m.bot_logo_url || "";

    if (!notice && !tgUrl && !logoUrl) {
      const r = await edgeCall({ action: "site_info" });
      const d = await r.json().catch(() => ({}));
      if (d.ok) {
        notice = d.notice || "";
        tgUrl = d.telegram_url || "";
        logoUrl = d.logo_url || "";
      }
    }

    if (notice.trim()) {
      $("noticeText").textContent = notice.trim();
      $("noticeBar").classList.remove("hidden");
    } else {
      $("noticeBar").classList.add("hidden");
    }
    if (logoUrl.trim()) {
      $("siteLogo").src = logoUrl.trim();
      $("siteLogo").style.visibility = "visible";
      $("faviconLink").href = logoUrl.trim();
      $("appleIconLink").href = logoUrl.trim();
    }
    if (tgUrl.trim()) {
      $("tgSupportLink").href = tgUrl.trim();
      $("tgSupportLink").classList.remove("hidden");
      $("pendingTgLink").href = tgUrl.trim();
      $("pendingTgLink").classList.remove("hidden");
    }
  } catch (_) {}
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function loginWithGoogle() {
  if (location.protocol === "file:" || location.origin === "null") {
    return showToast("Google Login only works on live https:// website.", "error");
  }
  const r = location.origin + location.pathname.replace(/index\.html$/, "");
  const rawNonce = crypto.randomUUID ? crypto.randomUUID() : (Date.now() + "_" + Math.random().toString(36).slice(2));
  localStorage.setItem("vs_g_nonce", rawNonce);
  const hashedNonce = await sha256Hex(rawNonce);
  const p = new URLSearchParams({
    client_id: CONFIG.GOOGLE_CLIENT_ID,
    redirect_uri: r,
    response_type: "id_token",
    scope: "openid email profile",
    nonce: hashedNonce,
    prompt: "select_account"
  });
  location.href = "https://accounts.google.com/o/oauth2/v2/auth?" + p.toString();
}

function renderGoogleButton() {
  const wrap = $("googleBtnWrap");
  if (!wrap) return;
  wrap.innerHTML = "";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn-secondary";
  btn.style.cssText = "width:100%;max-width:300px;background:#fff;color:#111827;border:1px solid #d1d5db;";
  btn.textContent = "Continue with Google";
  btn.onclick = loginWithGoogle;
  wrap.appendChild(btn);
}

async function fetchProfile(uid) {
  const { data, error } = await sb.from("profiles").select("*").eq("id", uid).maybeSingle();
  if (!error && data) return data;
  try {
    const r = await edgeCall({ action: "my_status" }, true);
    const d = await r.json();
    return d.profile || null;
  } catch (_) {
    return null;
  }
}

async function syncUserState(session) {
  if (handlingAuth) return;
  handlingAuth = true;
  clearInterval(pollTimer);
  try {
    currentSession = session;
    if (!session) {
      currentProfile = null;
      showView("viewAuth");
      renderGoogleButton();
      return;
    }

    let prof = await fetchProfile(session.user.id);
    if (!prof) {
      const m = session.user.user_metadata || {};
      const { data: created } = await sb.from("profiles").insert({
        id: session.user.id,
        email: session.user.email,
        name: m.full_name || m.name || "",
        photo_url: "",
        profile_completed: false,
        approved: false
      }).select("*").maybeSingle();
      prof = created || null;
    }
    currentProfile = prof;

    if (!currentProfile || !currentProfile.profile_completed || !currentProfile.username || !currentProfile.photo_url) {
      $("compFullName").value = currentProfile?.name || session.user?.user_metadata?.full_name || "";
      showView("viewComplete");
      return;
    }

    if (currentProfile.banned) {
      $("blockedMsg").textContent = "Your account has been suspended or rejected by an administrator.";
      showView("viewBlocked");
      return;
    }

    if (!currentProfile.approved) {
      $("pendingAvatar").src = currentProfile.photo_url;
      $("pendingName").textContent = (currentProfile.name || "User") + " (@" + currentProfile.username + ")";
      showView("viewPending");
      startApprovalPolling();
      return;
    }

    $("studioAvatar").src = currentProfile.photo_url;
    $("studioUserName").textContent = currentProfile.name || currentProfile.username;
    showView("viewStudio");
    populateVoiceSelect();
    refreshElevenLabsStatus();
  } finally {
    handlingAuth = false;
  }
}

function startApprovalPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (!currentSession) return clearInterval(pollTimer);
    try {
      const fp = await fetchProfile(currentSession.user.id);
      if (fp && fp.approved && !fp.banned) {
        clearInterval(pollTimer);
        playReadySound();
        sendBrowserNotify("Account Approved!", "Welcome to Voice Studio. Your account is now active.");
        syncUserState(currentSession);
      } else if (fp && fp.banned) {
        clearInterval(pollTimer);
        syncUserState(currentSession);
      }
    } catch (_) {}
  }, 4500);
}

function populateVoiceSelect() {
  const vSel = $("voiceSelect");
  const sWrap = $("speedWrap");
  const elBox = $("elStatusBox");
  vSel.innerHTML = "";
  if (currentMode === "fast") {
    FAST_VOICES.forEach((v) => {
      const o = document.createElement("option");
      o.value = v.id;
      o.textContent = v.label;
      vSel.appendChild(o);
    });
    const spSel = $("speedSelect");
    spSel.innerHTML = "";
    FAST_SPEEDS.forEach((s) => {
      const o = document.createElement("option");
      o.value = s.id;
      o.textContent = s.label;
      if (s.id === "+0%") o.selected = true;
      spSel.appendChild(o);
    });
    sWrap.classList.remove("hidden");
    elBox.classList.add("hidden");
  } else {
    sWrap.classList.add("hidden");
    elBox.classList.remove("hidden");
    if (elState.voices && elState.voices.length) {
      elState.voices.forEach((v) => {
        const o = document.createElement("option");
        o.value = v.id;
        o.textContent = v.name;
        vSel.appendChild(o);
      });
    } else {
      const o = document.createElement("option");
      o.value = "";
      o.textContent = "No ElevenLabs voices added yet";
      vSel.appendChild(o);
    }
    renderElBanner();
  }
}

function renderElBanner() {
  const txt = $("elStatusText");
  const row = $("elStatusRow");
  const switchBtn = $("elFallbackBtn");
  if (elState.active && elState.remaining > 0) {
    txt.textContent = "Live - " + elState.account_name + " | " + Number(elState.remaining).toLocaleString() + " Credits Left";
    row.className = "el-badge live";
    switchBtn.classList.add("hidden");
  } else {
    txt.textContent = "Credits Finished - Switch to 24x7 Fast Voices (Free)";
    row.className = "el-badge empty";
    switchBtn.classList.remove("hidden");
  }
}

async function refreshElevenLabsStatus() {
  try {
    const r = await edgeCall({ action: "elevenlabs_status" });
    const d = await r.json();
    if (d.ok) {
      elState = d;
      if (currentMode === "elevenlabs") populateVoiceSelect();
    }
  } catch (_) {}
}

function splitScriptChunks(text, maxLen = 1200) {
  const clean = text.replace(/\r\n/g, "\n").trim();
  const paras = clean.split(/\n+/);
  const rawChunks = [];
  for (const p of paras) {
    const sents = p.split(/(?<=[.!?।])\s+/);
    let buf = "";
    for (const s of sents) {
      if ((buf + " " + s).trim().length <= maxLen) {
        buf = (buf ? buf + " " : "") + s;
      } else {
        if (buf) rawChunks.push(buf.trim());
        if (s.length <= maxLen) {
          buf = s;
        } else {
          const words = s.split(/\s+/);
          let wbuf = "";
          for (const w of words) {
            if ((wbuf + " " + w).trim().length <= maxLen) wbuf = (wbuf ? wbuf + " " : "") + w;
            else { if (wbuf) rawChunks.push(wbuf); wbuf = w; }
          }
          buf = wbuf;
        }
      }
    }
    if (buf) rawChunks.push(buf.trim());
  }
  return rawChunks.filter((c) => /[\p{L}\p{N}]/u.test(c));
}

function playReadySound() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [523.25, 659.25, 783.99].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.08, ctx.currentTime + i * 0.1);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.1 + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.1);
      osc.stop(ctx.currentTime + i * 0.1 + 0.35);
    });
  } catch (_) {}
}

async function sendBrowserNotify(title, body) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg && reg.showNotification) {
      await reg.showNotification(title, { body, icon: $("siteLogo").src || undefined, tag: "vs-ready" });
      return;
    }
  } catch (_) {}
  try { new Notification(title, { body }); } catch (_) {}
}

function setProgress(pct, label) {
  $("progressWrap").classList.remove("hidden");
  $("progressBar").style.width = pct + "%";
  $("progressPct").textContent = Math.round(pct) + "%";
  $("progressLabel").textContent = label;
}

async function generateAudio() {
  if (isGenerating) return;
  const text = $("scriptInput").value.trim();
  if (!text) return showToast("Please enter a script first.", "error");
  if (text.length > MAX_CHARS) return showToast("Script exceeds 10,000 character limit.", "error");

  const voice = $("voiceSelect").value;
  if (!voice) return showToast("Please select a valid voice.", "error");

  isGenerating = true;
  abortCtrl = new AbortController();
  $("generateBtn").classList.add("hidden");
  $("cancelBtn").classList.remove("hidden");
  $("bgBanner").classList.remove("hidden");
  $("audioCard").classList.add("hidden");
  setProgress(5, "Preparing audio...");

  try {
    let finalBlob = null;
    if (currentMode === "fast") {
      const rate = $("speedSelect").value || "+0%";
      const chunks = splitScriptChunks(text, 1200);
      if (!chunks.length) throw new Error("Enter readable text (punctuation/emojis only cannot be spoken).");

      const parts = [];
      for (let i = 0; i < chunks.length; i++) {
        if (abortCtrl.signal.aborted) throw new Error("Cancelled");
        const pct = 5 + Math.round(((i + 0.5) / chunks.length) * 90);
        setProgress(pct, "Synthesizing part " + (i + 1) + " of " + chunks.length + "...");

        let okBytes = null;
        let lastErr = "Server error";
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const res = await fetch("/api/tts", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ text: chunks[i], voice, rate }),
              signal: abortCtrl.signal
            });
            if (res.ok) {
              okBytes = new Uint8Array(await res.arrayBuffer());
              break;
            }
            const errJson = await res.json().catch(() => ({}));
            lastErr = errJson.error || ("HTTP " + res.status);
          } catch (err) {
            if (err.name === "AbortError") throw err;
            lastErr = err.message || "Network error";
          }
          if (attempt === 0) await new Promise((r) => setTimeout(r, 600));
        }
        if (!okBytes || !okBytes.length) throw new Error(lastErr);
        parts.push(okBytes);
      }
      finalBlob = new Blob(parts, { type: "audio/mpeg" });
    } else {
      setProgress(25, "Generating with ElevenLabs...");
      const res = await fetch(EDGE_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: CONFIG.SUPABASE_ANON_KEY,
          Authorization: "Bearer " + (currentSession?.access_token || "")
        },
        body: JSON.stringify({ action: "elevenlabs_clone", text, voice_id: voice }),
        signal: abortCtrl.signal
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        await refreshElevenLabsStatus();
        throw new Error(err.error || "ElevenLabs generation failed");
      }
      setProgress(85, "Finalizing MP3...");
      finalBlob = await res.blob();
      refreshElevenLabsStatus();
    }

    setProgress(100, "Ready!");
    if (currentAudioUrl) URL.revokeObjectURL(currentAudioUrl);
    currentAudioUrl = URL.createObjectURL(finalBlob);
    $("audioPlayer").src = currentAudioUrl;
    $("downloadBtn").href = currentAudioUrl;
    $("audioCard").classList.remove("hidden");
    playReadySound();
    sendBrowserNotify("Voice Studio Ready!", "Your MP3 audio is ready to play and download.");
    showToast("Audio generated successfully!", "success");
  } catch (err) {
    if (err.name === "AbortError" || err.message === "Cancelled") {
      showToast("Generation cancelled.", "info");
    } else {
      showToast(err.message || "Generation failed", "error");
    }
    $("progressWrap").classList.add("hidden");
  } finally {
    isGenerating = false;
    $("generateBtn").classList.remove("hidden");
    $("cancelBtn").classList.add("hidden");
    $("bgBanner").classList.add("hidden");
  }
}

function setupAvatarCropper() {
  $("compAvatarInput").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 240;
      canvas.height = 240;
      const ctx = canvas.getContext("2d");
      const minSide = Math.min(img.width, img.height);
      const sx = (img.width - minSide) / 2;
      const sy = (img.height - minSide) / 2;
      ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, 240, 240);
      canvas.toBlob((blob) => {
        avatarBlob = blob;
        $("avatarPreview").src = URL.createObjectURL(blob);
        $("avatarPreview").classList.remove("hidden");
      }, "image/jpeg", 0.88);
    };
    img.src = URL.createObjectURL(file);
  });
}

function bindEvents() {
  $("tabSignIn").onclick = () => {
    $("tabSignIn").classList.add("active");
    $("tabSignUp").classList.remove("active");
    $("signInForm").classList.remove("hidden");
    $("signUpForm").classList.add("hidden");
  };
  $("tabSignUp").onclick = () => {
    $("tabSignUp").classList.add("active");
    $("tabSignIn").classList.remove("active");
    $("signUpForm").classList.remove("hidden");
    $("signInForm").classList.add("hidden");
  };

  $("signInForm").onsubmit = async (e) => {
    e.preventDefault();
    let identifier = $("loginIdent").value.trim();
    const password = $("loginPass").value;
    if (!identifier || !password) return showToast("Enter email/username and password.", "error");
    if (!identifier.includes("@")) {
      const cleanUn = identifier.toLowerCase().replace(/^@/, "");
      const { data: em } = await sb.rpc("get_email_by_username", { p_username: cleanUn });
      if (em) {
        identifier = em;
      } else {
        const r = await edgeCall({ action: "lookup_email", username: cleanUn });
        const d = await r.json().catch(() => ({}));
        if (!d.email) return showToast("Username not found.", "error");
        identifier = d.email;
      }
    }
    const { data, error } = await sb.auth.signInWithPassword({ email: identifier, password });
    if (error) return showToast(error.message, "error");
    if (data?.session) syncUserState(data.session);
  };

  $("signUpForm").onsubmit = async (e) => {
    e.preventDefault();
    const email = $("regEmail").value.trim();
    const password = $("regPass").value;
    if (!email || password.length < 6) return showToast("Valid email and 6+ char password required.", "error");
    const { data, error } = await sb.auth.signUp({ email, password });
    if (error) return showToast(error.message, "error");
    if (data.session) {
      showToast("Account created! Complete your profile.", "success");
      syncUserState(data.session);
    } else {
      showToast("Check your email to confirm, then sign in.", "info");
    }
  };

  $("forgotPassBtn").onclick = async () => {
    let raw = prompt("Enter your account Email or Username to receive a password reset link:");
    if (!raw) return;
    raw = raw.trim();
    if (!raw.includes("@")) {
      const { data: em } = await sb.rpc("get_email_by_username", { p_username: raw.toLowerCase().replace(/^@/, "") });
      if (em) raw = em;
    }
    const r = location.origin + location.pathname.replace(/index\.html$/, "");
    const { error } = await sb.auth.resetPasswordForEmail(raw, { redirectTo: r });
    if (error) showToast(error.message, "error");
    else showToast("Reset link sent to " + raw + "!", "success");
  };

  $("resetForm").onsubmit = async (e) => {
    e.preventDefault();
    const p = $("newResetPass").value;
    if (p.length < 6) return showToast("Password must be at least 6 characters.", "error");
    const { error } = await sb.auth.updateUser({ password: p });
    if (error) return showToast(error.message, "error");
    showToast("Password updated!", "success");
    history.replaceState(null, "", location.pathname);
    const { data } = await sb.auth.getSession();
    syncUserState(data.session);
  };

  $("compUsername").addEventListener("input", () => {
    const val = $("compUsername").value.trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
    $("compUsername").value = val;
    clearTimeout(userCheckTimer);
    $("usernameStatus").textContent = val.length < 3 ? "Minimum 3 characters" : "Checking...";
    $("usernameSuggestions").innerHTML = "";
    if (val.length < 3) return;
    userCheckTimer = setTimeout(async () => {
      const r = await edgeCall({ action: "check_username", username: val });
      const d = await r.json();
      $("usernameStatus").textContent = d.available ? "Username available!" : "Already taken. Try a suggestion:";
      $("usernameStatus").className = d.available ? "hint ok" : "hint err";
      if (!d.available && d.suggestions) {
        d.suggestions.forEach((s) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "chip-btn";
          btn.textContent = s;
          btn.onclick = () => { $("compUsername").value = s; $("compUsername").dispatchEvent(new Event("input")); };
          $("usernameSuggestions").appendChild(btn);
        });
      }
    }, 350);
  });

  $("completeForm").onsubmit = async (e) => {
    e.preventDefault();
    const name = $("compFullName").value.trim();
    const username = $("compUsername").value.trim();
    const password = $("compPassword").value;
    if (!name || username.length < 3 || password.length < 6) {
      return showToast("Fill Name, Username (3+ chars), and Password (6+ chars).", "error");
    }
    if (!avatarBlob) return showToast("Please upload a profile photo (cropped to 240x240).", "error");
    $("compSubmitBtn").disabled = true;
    try {
      const pwRes = await sb.auth.updateUser({ password });
      if (pwRes.error && !String(pwRes.error.message).toLowerCase().includes("different")) throw pwRes.error;
      const filePath = currentSession.user.id + "/av_" + Date.now() + ".jpg";
      const up = await sb.storage.from("avatars").upload(filePath, avatarBlob, { contentType: "image/jpeg" });
      if (up.error) throw up.error;
      const { data: pub } = sb.storage.from("avatars").getPublicUrl(filePath);
      const photo_url = pub.publicUrl;
      const res = await edgeCall({ action: "complete_profile", name, username, photo_url }, true);
      const d = await res.json();
      if (!d.ok) throw new Error(d.error || "Failed saving profile");
      showToast("Profile submitted for admin approval!", "success");
      syncUserState(currentSession);
    } catch (err) {
      showToast(err.message || "Error saving profile", "error");
    } finally {
      $("compSubmitBtn").disabled = false;
    }
  };

  $("modeFastBtn").onclick = () => {
    currentMode = "fast";
    $("modeFastBtn").classList.add("active");
    $("modeElBtn").classList.remove("active");
    populateVoiceSelect();
  };
  $("modeElBtn").onclick = () => {
    currentMode = "elevenlabs";
    $("modeElBtn").classList.add("active");
    $("modeFastBtn").classList.remove("active");
    populateVoiceSelect();
    refreshElevenLabsStatus();
  };
  $("elFallbackBtn").onclick = () => $("modeFastBtn").click();

  $("scriptInput").addEventListener("input", () => {
    let val = $("scriptInput").value;
    if (val.length > MAX_CHARS) {
      val = val.slice(0, MAX_CHARS);
      $("scriptInput").value = val;
    }
    $("charCounter").textContent = val.length.toLocaleString() + " / 10,000 characters";
    $("charCounter").classList.toggle("warn", val.length > 9000);
  });

  $("clearScriptBtn").onclick = () => {
    $("scriptInput").value = "";
    $("scriptInput").dispatchEvent(new Event("input"));
  };
  $("generateBtn").onclick = generateAudio;
  $("cancelBtn").onclick = () => abortCtrl && abortCtrl.abort();

  $("playPauseBtn").onclick = () => {
    const p = $("audioPlayer");
    if (p.paused) { p.play(); $("playPauseBtn").textContent = "Pause"; }
    else { p.pause(); $("playPauseBtn").textContent = "Play"; }
  };
  $("audioPlayer").onplay = () => { $("playPauseBtn").textContent = "Pause"; };
  $("audioPlayer").onpause = () => { $("playPauseBtn").textContent = "Play"; };

  const doSignOut = async () => {
    clearInterval(pollTimer);
    await sb.auth.signOut();
    syncUserState(null);
  };
  $("signOutBtn").onclick = doSignOut;
  $("pendingSignOut").onclick = doSignOut;
  $("blockedSignOut").onclick = doSignOut;

  const askNotify = async () => {
    if (!("Notification" in window)) return showToast("Notifications not supported on this browser.", "error");
    const perm = await Notification.requestPermission();
    showToast(perm === "granted" ? "Notifications enabled!" : "Permission denied.", perm === "granted" ? "success" : "info");
  };
  $("notifyPermBtn").onclick = askNotify;
  $("pendingNotifyBtn").onclick = askNotify;

  $("openContactBtn").onclick = () => $("contactModal").classList.remove("hidden");
  $("closeContactBtn").onclick = () => $("contactModal").classList.add("hidden");
  $("contactForm").onsubmit = async (e) => {
    e.preventDefault();
    const name = $("contactName").value.trim() || currentProfile?.name || "User";
    const email = $("contactEmail").value.trim() || currentSession?.user?.email || "";
    const message = $("contactMsg").value.trim();
    if (!message) return showToast("Write a message first.", "error");
    const r = await edgeCall({ action: "contact_submit", name, email, message });
    const d = await r.json();
    if (d.ok) {
      $("contactMsg").value = "";
      $("contactModal").classList.add("hidden");
      showToast("Message sent to Admin!", "success");
    } else {
      showToast(d.error || "Failed sending message", "error");
    }
  };
}

window.addEventListener("DOMContentLoaded", async () => {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  bindEvents();
  setupAvatarCropper();
  loadSiteInfo();

  const q = new URLSearchParams(location.search);
  const h = new URLSearchParams(location.hash.replace(/^#/, ""));
  const authErr = q.get("error_description") || h.get("error_description") || q.get("error") || h.get("error");
  if (authErr) {
    showToast("Login Error: " + decodeURIComponent(authErr.replace(/\+/g, " ")), "error");
    history.replaceState(null, "", location.pathname);
  }

  if (location.hash.includes("type=recovery") || q.get("type") === "recovery") {
    showView("viewReset");
    return;
  }

  const idToken = h.get("id_token");
  if (idToken) {
    const rawNonce = localStorage.getItem("vs_g_nonce") || "";
    localStorage.removeItem("vs_g_nonce");
    history.replaceState(null, "", location.pathname);
    const { data, error } = await sb.auth.signInWithIdToken({
      provider: "google",
      token: idToken,
      nonce: rawNonce || undefined
    });
    if (error) {
      showToast("Google Login Error: " + error.message, "error");
      showView("viewAuth");
      renderGoogleButton();
      return;
    }
    if (data?.session) {
      await syncUserState(data.session);
      return;
    }
  }

  sb.auth.onAuthStateChange((event, session) => {
    if (event === "PASSWORD_RECOVERY") {
      showView("viewReset");
    } else if (event === "SIGNED_OUT") {
      syncUserState(null);
    }
  });

  const { data } = await sb.auth.getSession();
  await syncUserState(data.session);
});