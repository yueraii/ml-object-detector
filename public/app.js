"use strict";

const SUPABASE_URL = "https://kfzjxqizphrzxpiswzwj.supabase.co/";
const SUPABASE_ANON_KEY = "sb_publishable_LwlgZMYQ-Oaz-QcLjJde4w_HQQaN88L";
const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const $ = id => document.getElementById(id);
const controls = $("detector"), picker = $("photo"), preview = $("result"), video = $("camera-video");
let models = [], photo = null, busy = false, imageTicket = 0;
let historyData = [], feedbackData = [], lastBoxes = [], stream = null, camLoop = false;
let classChart = null, modelChart = null;
let currentUser = null; 

const palette = ["#ffb323","#35dca1","#6cc5ff","#e98cff","#ff8e79"];
function color(label) {
  const n = Array.from(String(label)).reduce((s,c) => s + c.codePointAt(0), 0) % palette.length;
  return palette[n];
}

// Navigation tabs
document.querySelectorAll("#nav-tabs button").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#nav-tabs button").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
    btn.classList.add("active");
    $("tab-" + btn.dataset.tab).classList.add("active");
    if (btn.dataset.tab === "history") loadHistory();
    if (btn.dataset.tab === "analytics") renderCharts();
    if (btn.dataset.tab === "account") updateAuthUI();
  });
});

function lock() {
  controls.disabled = busy || !models.length;
  picker.disabled = $("confidence").disabled = busy;
  $("detect").disabled = busy || !models.length || !photo;
  $("btn-download").disabled = !lastBoxes.length && !photo;
  $("samples").querySelectorAll("button").forEach(b => b.disabled = busy);
}

function iou(a, b) {
  const x1 = Math.max(a.left, b.left);
  const y1 = Math.max(a.top, b.top);
  const x2 = Math.min(a.right, b.right);
  const y2 = Math.min(a.bottom, b.bottom);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter === 0) return 0;
  const areaA = (a.right - a.left) * (a.bottom - a.top);
  const areaB = (b.right - b.left) * (b.bottom - b.top);
  return inter / (areaA + areaB - inter);
}

function suppressOverlaps(boxes, iouThreshold = 0.45) {
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const box of sorted) {
    if (!kept.some(k => iou(k, box) > iouThreshold)) {
      kept.push(box);
    }
  }
  return kept;
}



function display(boxes) {
  boxes = suppressOverlaps(boxes);
  lastBoxes = boxes;
  $("list").replaceChildren();
  $("class-counts").replaceChildren();
  $("count").textContent = boxes.length + (boxes.length === 1 ? " object" : " objects");

  const counts = {};
  for (const b of boxes) counts[b.label] = (counts[b.label] || 0) + 1;
  Object.entries(counts).forEach(([label, n]) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = `${label}: ${n}`;
    $("class-counts").append(chip);
  });

  if (!photo) return;
  const ratio = Math.min(1, 1600 / Math.max(photo.naturalWidth || photo.videoWidth, photo.naturalHeight || photo.videoHeight));
  const w = photo.naturalWidth || photo.videoWidth;
  const h = photo.naturalHeight || photo.videoHeight;
  preview.width = Math.max(1, Math.round(w * ratio));
  preview.height = Math.max(1, Math.round(h * ratio));
  const ctx = preview.getContext("2d");
  ctx.drawImage(photo, 0, 0, preview.width, preview.height);
  const sx = preview.width / w, sy = preview.height / h;
  const font = Math.max(15, Math.round(Math.max(preview.width, preview.height) / 35));
  ctx.font = "bold " + font + "px sans-serif";
  ctx.lineWidth = Math.max(3, font / 5);

  for (const box of boxes) {
    const ink = color(box.label);
    const percent = Math.round(box.score * 100) + "%";
    const text = box.label + " " + percent;
    const x = box.left * sx, y = box.top * sy;
    ctx.strokeStyle = ink;
    ctx.strokeRect(x, y, (box.right - box.left) * sx, (box.bottom - box.top) * sy);
    const tw = ctx.measureText(text).width + 10;
    const tx = Math.max(0, Math.min(x, preview.width - tw));
    const ty = Math.max(0, y - font - 7);
    ctx.fillStyle = ink; ctx.fillRect(tx, ty, tw, font + 6);
    ctx.fillStyle = "#132c25"; ctx.fillText(text, tx + 5, ty + font);

    const li = document.createElement("li"), dot = document.createElement("span");
    dot.className = "dot"; dot.style.backgroundColor = ink;
    li.append(dot, document.createTextNode(box.label));
    if (models.length > 1) {
      const from = document.createElement("span");
      from.className = "model-name"; from.textContent = box.model;
      li.append(from);
    }
    const score = document.createElement("strong"); score.textContent = percent;
    li.append(score);
    $("list").append(li);
  }
}

async function saveDetections(boxes) {
  if (!boxes.length) return;
  try {
    await fetch("/api/detections", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(boxes.map(b => ({
        model: b.model,
        label: b.label,
        confidence: Number(b.score.toFixed(4))
      })))
    });
    loadHistory();
  } catch (e) { console.error("Failed to save detections:", e); }
}

async function loadPhoto(url, description, isObjectURL = false) {
  stopCamera();
  const ticket = ++imageTicket;
  photo = null; preview.hidden = true; $("empty").hidden = false; display([]); lock();
  try {
    const next = new Image(); next.src = url; await next.decode();
    if (ticket !== imageTicket) return;
    photo = next; preview.hidden = false; $("empty").hidden = true;
    $("file-name").textContent = description; display([]);
    $("status").textContent = "Photo ready. Select Detect objects.";
  } catch {
    if (ticket === imageTicket) $("status").textContent = "This image could not be opened. Choose a JPG, PNG or WebP.";
  } finally {
    if (isObjectURL) URL.revokeObjectURL(url);
    lock();
  }
}

// Single & Multiple Image Upload (Features 5 & 7)
picker.addEventListener("change", async () => {
  const files = Array.from(picker.files || []);
  $("batch-results").replaceChildren();
  if (!files.length) return;
  if (files.length === 1) {
    loadPhoto(URL.createObjectURL(files[0]), files[0].name, true);
    return;
  }
  $("status").textContent = `Running batch detection on ${files.length} images…`;
  const selection = controls.value === "*" ? models : models.filter(m => m.id === controls.value);
  const thr = Number($("confidence").value) / 100;
  for (const file of files) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image(); img.src = url; await img.decode();
      const boxes = [];
      for (const m of selection) boxes.push(...await Detector.run(img, m, thr));
      const card = document.createElement("div"); card.className = "batch-card";
      card.innerHTML = `<strong>${file.name}</strong><br>${boxes.length ? boxes.map(b => `${b.label} (${Math.round(b.score*100)}%)`).join(", ") : "No objects detected."}`;
      $("batch-results").append(card);
      await saveDetections(boxes);
    } catch {
      const card = document.createElement("div"); card.className = "batch-card";
      card.textContent = `${file.name}: failed to process.`;
      $("batch-results").append(card);
    } finally { URL.revokeObjectURL(url); }
  }
  $("status").textContent = `Batch complete (${files.length} images).`;
});

// Live Camera Detection (Feature 6)
async function startCamera() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    video.srcObject = stream;
    video.hidden = true; preview.hidden = false; $("empty").hidden = true;
    $("btn-camera").hidden = true; $("btn-stop-camera").hidden = false;
    camLoop = true;
    $("status").textContent = "Live camera active.";
    loopCamera();
  } catch (e) {
    $("status").textContent = "Camera access denied or unavailable: " + e.message;
  }
}
function stopCamera() {
  camLoop = false;
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  video.hidden = true;
  $("btn-camera").hidden = false; $("btn-stop-camera").hidden = true;
}
const frameCanvas = document.createElement("canvas");
const frameCtx = frameCanvas.getContext("2d");

async function loopCamera() {
  if (!camLoop || !stream) return;
  if (video.readyState >= 2 && video.videoWidth > 0 && models.length) {
    frameCanvas.width = video.videoWidth;
    frameCanvas.height = video.videoHeight;
    frameCtx.drawImage(video, 0, 0, frameCanvas.width, frameCanvas.height);

    // Give the offscreen canvas naturalWidth/naturalHeight so detector.js reads it like an <img>
    frameCanvas.naturalWidth = frameCanvas.width;
    frameCanvas.naturalHeight = frameCanvas.height;
    photo = frameCanvas;

    const selection = controls.value === "*" ? models : models.filter(m => m.id === controls.value);
    const thr = Number($("confidence").value) / 100;
    const t0 = performance.now();
    const boxes = [];
    for (const m of selection) {
      boxes.push(...await Detector.run(frameCanvas, m, thr));
    }
    const dt = (performance.now() - t0).toFixed(1);
    $("inference-time").textContent = `Inference time: ${dt} ms`;
    display(boxes);
  }
  if (camLoop) requestAnimationFrame(loopCamera);
}
$("btn-camera").addEventListener("click", startCamera);
$("btn-stop-camera").addEventListener("click", stopCamera);

// Manual Detect click (with Inference Time Monitoring)
$("detect").addEventListener("click", async () => {
  if (busy || !photo) return;
  busy = true; lock(); display([]);
  const selection = controls.value === "*" ? models : models.filter(m => m.id === controls.value);
  const t0 = performance.now();
  try {
    const boxes = [];
    for (const model of selection) {
      $("status").textContent = "Running " + model.title + "…";
      boxes.push(...await Detector.run(photo, model, Number($("confidence").value) / 100));
    }
    const elapsed = (performance.now() - t0).toFixed(1);
    boxes.sort((a, b) => b.score - a.score);
    display(boxes);
    $("inference-time").textContent = `Inference time: ${elapsed} ms (local browser WASM)`;
    $("status").textContent = boxes.length ? "Detection complete." : "No objects met this threshold.";
    if (boxes.length) await saveDetections(boxes);
  } catch (e) {
    $("status").textContent = "Detection failed: " + e.message;
  } finally { busy = false; lock(); }
});

// Download annotated image (Feature 16)
$("btn-download").addEventListener("click", () => {
  const link = document.createElement("a");
  link.download = `detection-${Date.now()}.png`;
  link.href = preview.toDataURL("image/png");
  link.click();
});

// Feedback (Feature 18)
$("btn-feedback").addEventListener("click", async () => {
  const payload = {
    model: controls.value === "*" ? "All" : controls.value,
    issue_type: $("feedback-issue").value,
    notes: $("feedback-notes").value.trim(),
    user_email: currentUser ? currentUser.email : "guest"
  };
  try {
    const r = await fetch("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!r.ok) throw new Error("Server returned " + r.status);
    $("feedback-status").textContent = "Feedback saved to Supabase.";
    $("feedback-notes").value = "";
    loadFeedback();
  } catch (e) {
    $("feedback-status").textContent = "Failed to save feedback: " + e.message;
  }
});

// History & Filtering (Features 11 & 12)
async function loadHistory() {
  try {
    const r = await fetch("/api/detections");
    if (!r.ok) return;
    historyData = await r.json();
    $("stat-detections").textContent = historyData.length;
    renderHistory();
  } catch {}
}
function renderHistory() {
  const q = $("filter-search").value.toLowerCase();
  const m = $("filter-model").value;
  const d = $("filter-date").value;
  const rows = historyData.filter(r =>
    (!q || String(r.label).toLowerCase().includes(q) || String(r.model).toLowerCase().includes(q)) &&
    (!m || r.model === m) &&
    (!d || String(r.created_at).startsWith(d))
  );
  $("history-body").replaceChildren();
  for (const r of rows) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${r.id}</td><td>${r.model}</td><td>${r.label}</td><td>${Math.round(r.confidence*100)}%</td><td>${new Date(r.created_at).toLocaleString()}</td>`;
    $("history-body").append(tr);
  }
}
["filter-search","filter-model","filter-date"].forEach(id => $(id).addEventListener("input", renderHistory));
$("btn-refresh-history").addEventListener("click", loadHistory);

// CSV Report Export (Feature 17)
$("btn-export-csv").addEventListener("click", () => {
  const csv = ["id,model,label,confidence,created_at", ...historyData.map(r => `${r.id},${r.model},${r.label},${r.confidence},${r.created_at}`)].join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `detections-report-${Date.now()}.csv`;
  link.click();
});

// Analytics Charts (Feature 13)
function renderCharts() {
  if (!window.Chart) return;
  const byClass = {}, byModel = {};
  for (const r of historyData) {
    byClass[r.label] = (byClass[r.label] || 0) + 1;
    byModel[r.model] = (byModel[r.model] || 0) + 1;
  }
  if (classChart) classChart.destroy();
  if (modelChart) modelChart.destroy();
  classChart = new Chart($("chart-classes"), {
    type: "bar",
    data: { labels: Object.keys(byClass), datasets: [{ label: "Count", data: Object.values(byClass), backgroundColor: "#1b6b4f" }] }
  });
  modelChart = new Chart($("chart-models"), {
    type: "pie",
    data: { labels: Object.keys(byModel), datasets: [{ data: Object.values(byModel), backgroundColor: palette }] }
  });
}

// Feedback & Admin panel (Features 3 & 18)
async function loadFeedback() {
  try {
    const r = await fetch("/api/feedback");
    if (!r.ok) return;
    feedbackData = await r.json();
    $("stat-feedback").textContent = feedbackData.length;
    $("admin-feedback-body").replaceChildren();
    for (const f of feedbackData) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${f.id}</td><td>${f.model||""}</td><td>${f.issue_type}</td><td>${f.notes||""}</td><td>${f.user_email||""}</td><td>${new Date(f.created_at).toLocaleString()}</td>`;
      $("admin-feedback-body").append(tr);
    }
  } catch {}
}

// ============================================================================
// REAL SUPABASE AUTH + PROFILE ROLE SYNC + ADMIN PANEL
// ============================================================================

async function fetchUserProfile(user) {
  if (!user) return null;
  const { data, error } = await supabaseClient
    .from("profiles")
    .select("id, email, role")
    .eq("id", user.id)
    .single();

  if (error || !data) return { id: user.id, email: user.email, role: "user" };
  return data;
}

async function updateAuthUI() {
  const isLogged = !!currentUser;
  const isAdmin = isLogged && currentUser.role === "admin";

  $("stat-role").textContent = isLogged ? currentUser.role : "Guest";
  $("btn-login").hidden = $("btn-register").hidden = isLogged;
  $("btn-logout").hidden = !isLogged;
  $("auth-title").textContent = isLogged
    ? `Signed in as ${currentUser.email} (${currentUser.role})`
    : "Sign in";

  // Strictly show Admin Panel ONLY when logged in AND role === "admin"
  const adminBox = $("admin-box");
  if (adminBox) {
    adminBox.hidden = !isAdmin;
    adminBox.style.display = isAdmin ? "" : "none";
  }

  if (isAdmin) {
    loadFeedback();
    loadAdminUsers();
  } else {
    // Clear sensitive admin rows when logged out or non-admin
    const tbody = $("admin-users-tbody");
    if (tbody) tbody.innerHTML = "";
  }
}

// 1. REGISTER: Creates user in auth.users -> trigger adds them to public.profiles
$("btn-register").addEventListener("click", async () => {
  const email = $("auth-email").value.trim();
  const password = $("auth-password").value;
  if (!email || password.length < 6) {
    $("auth-status").textContent = "Enter a valid email and 6+ char password.";
    return;
  }

  $("auth-status").textContent = "Creating account...";
  const { data, error } = await supabaseClient.auth.signUp({ email, password });

  if (error) {
    $("auth-status").textContent = `Signup error: ${error.message}`;
    return;
  }

  if (data.user) {
    currentUser = await fetchUserProfile(data.user);
    $("auth-status").textContent = data.session
      ? "Account created and signed in!"
      : "Account created! Check your email to confirm (or disable Confirm Email in Supabase).";
    updateAuthUI();
  }
});

// 2. LOGIN: Authenticates with Supabase & reads real role from public.profiles
$("btn-login").addEventListener("click", async () => {
  const email = $("auth-email").value.trim();
  const password = $("auth-password").value;
  if (!email || !password) {
    $("auth-status").textContent = "Enter your email and password.";
    return;
  }

  $("auth-status").textContent = "Signing in...";
  const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });

  if (error) {
    $("auth-status").textContent = `Login error: ${error.message}`;
    return;
  }

  currentUser = await fetchUserProfile(data.user);
  $("auth-status").textContent = "Signed in.";
  updateAuthUI();
});

// 3. LOGOUT
$("btn-logout").addEventListener("click", async () => {
  await supabaseClient.auth.signOut();
  currentUser = null;
  $("auth-status").textContent = "Signed out.";
  updateAuthUI();
});

// 4. RESTORE SESSION ON PAGE REFRESH
(async () => {
  const { data } = await supabaseClient.auth.getSession();
  if (data?.session?.user) {
    currentUser = await fetchUserProfile(data.session.user);
  }
  updateAuthUI();
})();

// ============================================================================
// ADMIN PANEL: VIEW ALL REGISTERED USERS & CHANGE ROLES
// ============================================================================
async function loadAdminUsers() {
  const tbody = $("admin-users-tbody");
  if (!tbody) return;

  const { data: users, error } = await supabaseClient
    .from("profiles")
    .select("id, email, role, created_at")
    .order("created_at", { ascending: false });

  if (error) {
    tbody.innerHTML = `<tr><td colspan="3">Error loading users: ${error.message}</td></tr>`;
    return;
  }

  tbody.innerHTML = (users || []).map((u) => {
    const nextRole = u.role === "admin" ? "user" : "admin";
    return `
      <tr>
        <td>${u.email}</td>
        <td><strong>${u.role}</strong></td>
        <td>
          <button type="button" onclick="changeUserRole('${u.id}', '${nextRole}')">
            Make ${nextRole}
          </button>
        </td>
      </tr>
    `;
  }).join("");
}

async function changeUserRole(userId, newRole) {
  const { error } = await supabaseClient
    .from("profiles")
    .update({ role: newRole })
    .eq("id", userId);

  if (error) {
    alert(`Could not update role: ${error.message}`);
    return;
  }

  // If you changed your own role, update the top UI immediately
  if (currentUser && currentUser.id === userId) {
    currentUser.role = newRole;
    updateAuthUI();
  } else {
    loadAdminUsers();
  }
}

$("confidence").addEventListener("input", () => { $("threshold").textContent = $("confidence").value + "%"; });

async function start() {
  try {
    if (!globalThis.ort) throw new Error("Browser runtime missing from /vendor/.");
    ort.env.wasm.wasmPaths = "/vendor/"; ort.env.wasm.numThreads = 1;
    const response = await fetch("/api/models");
    models = await response.json();
    $("stat-models").textContent = models.length;
    if (models.length > 1) controls.add(new Option("All listed detectors", "*"));
    for (const m of models) {
      controls.add(new Option(m.title, m.id));
      $("filter-model").add(new Option(m.title, m.title));
      const card = document.createElement("div"); card.className = "panel";
      card.innerHTML = `<h3>${m.title}</h3><p class="meta">Classes: ${(m.labels||[]).join(", ")}</p><p class="meta">Input: ${m.size||320}×${m.size||320} ONNX</p>`;
      $("dashboard-model-cards").append(card.cloneNode(true));
      $("model-info-grid").append(card);
    }
    $("status").textContent = "Choose a photo, start camera, or try a sample.";
    const res = await fetch("/samples.json");
    if (res.ok) for (const sample of await res.json()) {
      const b = document.createElement("button"); b.type = "button"; b.textContent = sample.title;
      b.onclick = () => { picker.value = ""; loadPhoto(sample.file, sample.description); };
      $("samples").append(b);
    }
    loadHistory();
    loadFeedback();
    updateAuthUI();
  } catch (e) { $("status").textContent = e.message; }
  lock();
}
start();