const $ = id => document.getElementById(id);
const home = $("home"), game = $("game"), result = $("result");
const video = $("video"), ring = $("ring"), intro = $("intro");
const count = $("count"), timer = $("timer"), feedback = $("feedback");
const chart = $("chart");
const DURATION = 30_000;
const SAMPLE_MS = 100;
const LEVELS = [
  { min: 0,  color: "#a9d8ff", text: "がんばって！" },
  { min: 20, color: "#bdebc3", text: "ふつう" },
  { min: 40, color: "#fff1a5", text: "いいね！" },
  { min: 60, color: "#ffd0a6", text: "とてもいいね！" },
  { min: 80, color: "#ffa7ca", text: "最高！" }
];

// 添付のモデルを使う場合は、同じフォルダに置き、
// MODEL_URL を "./face_landmarker.task" に変更してください。
const MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const MP_VERSION = "0.10.21";
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;

let detectorPromise, audio, active = null, lastRun = null;
let videoTimestamp = -Infinity;
const clamp = (x, min, max) => Math.min(max, Math.max(min, x));

function screen(visible) {
  for (const el of [home, game, result]) el.hidden = el !== visible;
}

function loadDetector() {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      const { FaceLandmarker, FilesetResolver } =
        await import(`${MP_BASE}/vision_bundle.mjs`);
      const files = await FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
      const options = {
        runningMode: "VIDEO",
        numFaces: 1,
        outputFaceBlendshapes: true,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5
      };
      try {
        return await FaceLandmarker.createFromOptions(files, {
          ...options, baseOptions: { modelAssetPath: MODEL_URL, delegate: "GPU" }
        });
      } catch {
        // GPU が使えない端末では CPU で再試行。
        return FaceLandmarker.createFromOptions(files, {
          ...options, baseOptions: { modelAssetPath: MODEL_URL, delegate: "CPU" }
        });
      }
    })().catch(error => {
      detectorPromise = null;
      throw error;
    });
  }
  return detectorPromise;
}

// スタートボタンのタップ中に呼び、iPad の音声再生制限に対応。
function unlockAudio() {
  try {
    const AudioClass = window.AudioContext || window.webkitAudioContext;
    if (!audio && AudioClass) audio = new AudioClass();
    audio?.resume().catch(() => {});
  } catch {
    // 音声が使えなくてもゲームは続ける。
  }
}

function note(run, hz, delay = 0, length = 0.12, volume = 0.07, type = "sine") {
  if (!audio || audio.state !== "running" || active !== run) return;
  const t = audio.currentTime + delay;
  const oscillator = audio.createOscillator();
  const gain = audio.createGain();
  oscillator.type = type;
  oscillator.frequency.value = hz;
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  oscillator.connect(gain);
  gain.connect(audio.destination);
  run.sounds.add(oscillator);
  oscillator.onended = () => {
    run.sounds.delete(oscillator);
    oscillator.disconnect();
    gain.disconnect();
  };
  oscillator.start(t);
  oscillator.stop(t + length + 0.02);
}

function playBgm(run) {
  const melody = [72, 76, 79, 76, 74, 77, 81, 77,
                  76, 79, 84, 79, 74, 77, 79, 71];
  const bass = [48, 50, 48, 43];
  const hz = midi => 440 * 2 ** ((midi - 69) / 12);
  let i = 0;
  const step = () => {
    note(run, hz(melody[i % melody.length]), 0, 0.17, 0.025, "triangle");
    if (i % 4 === 0) {
      note(run, hz(bass[Math.floor(i / 4) % bass.length]), 0, 0.25, 0.035);
    }
    i++;
  };
  step();
  run.bgm = setInterval(step, 250);
}

function levelSound(run, up) {
  const notes = up ? [660, 880, 1100] : [392, 330, 262];
  notes.forEach((hz, i) => note(run, hz, i * 0.065, 0.14, 0.08, "triangle"));
}

// 待機中に「やめる」を押しても、保留中の処理が復帰できるようにする。
function sleep(run, ms) {
  return new Promise(resolve => {
    const id = setTimeout(() => {
      run.cancelSleep = null;
      resolve();
    }, ms);
    run.cancelSleep = () => {
      clearTimeout(id);
      run.cancelSleep = null;
      resolve();
    };
  });
}

function stop(run) {
  if (active !== run) return;
  active = null;
  run.cancelSleep?.();
  cancelAnimationFrame(run.frame);
  clearInterval(run.bgm);
  for (const sound of run.sounds) {
    try { sound.stop(); } catch {}
  }
  run.stream?.getTracks().forEach(track => track.stop());
  video.pause();
  video.srcObject = null;
}

function showMessage(text, blink = false) {
  intro.textContent = text;
  intro.classList.toggle("blink", blink);
  intro.hidden = false;
}

function fail(run, message) {
  stop(run);
  $("error").textContent = message;
  screen(home);
  $("start").focus();
}

async function startGame() {
  if (active) return;
  unlockAudio();

  $("error").textContent = "";
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    $("error").textContent =
      "カメラを使うには、iPadのSafariでHTTPSの公開ページを開いてください。";
    return;
  }

  const run = {
    phase: "loading", sounds: new Set(), samples: [],
    value: null, level: null, pendingLevel: null, lastVideoTime: -1,
    lastFace: -Infinity, lastInference: -Infinity
  };
  active = run;
  for (const el of [count, ring, timer, feedback]) el.hidden = true;
  timer.classList.remove("urgent");
  screen(game);
  showMessage("カメラを準備しています…");

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: "user" },
        width: { ideal: 960 },
        height: { ideal: 720 }
      }
    });
    if (active !== run) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    run.stream = stream;
    for (const track of stream.getVideoTracks()) {
      track.addEventListener("ended", () => {
        if (active === run) fail(run, "カメラが停止しました。もう一度スタートしてください。");
      });
    }

    video.srcObject = stream;
    await video.play();
    if (active !== run) return;
    showMessage("笑顔判定モデルを読み込んでいます…");
    run.detector = await loadDetector();
    if (active !== run) return;

    showMessage("30秒間、笑顔をキープしよう！", true);
    await sleep(run, 3000);
    if (active !== run) return;
    intro.hidden = true;
    count.hidden = false;

    for (const number of [3, 2, 1]) {
      count.textContent = number;
      note(run, 520, 0, 0.22, 0.12, "triangle");
      await sleep(run, 1000);
      if (active !== run) return;
    }

    count.textContent = "スタート！";
    note(run, 880, 0, 0.27, 0.13, "triangle");
    note(run, 1175, 0.09, 0.23, 0.08);
    run.phase = "playing";
    run.start = performance.now();
    run.nextTick = 25_000;
    run.seconds = null;
    timer.hidden = feedback.hidden = false;
    playBgm(run);
    run.frame = requestAnimationFrame(now => update(run, now));
  } catch (error) {
    if (active !== run) return;
    console.error(error);
    const denied = ["NotAllowedError", "SecurityError"].includes(error.name);
    const missing = ["NotFoundError", "NotReadableError"].includes(error.name);
    fail(run, denied
      ? "Safariでカメラの使用を許可してから、もう一度スタートしてください。"
      : missing
        ? "カメラを開けませんでした。他のアプリを閉じてからお試しください。"
        : "ゲームを準備できませんでした。通信状態を確認して再度お試しください。");
  }
}

// object-fit: cover の拡大・切り取りと、カメラの左右反転を反映する。
function placeRing(points) {
  const stage = video.parentElement;
  const w = stage.clientWidth, h = stage.clientHeight;
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!w || !h || !vw || !vh) return;
  let minX = 1, maxX = 0, minY = 1, maxY = 0;
  for (const { x, y } of points) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  const scale = Math.max(w / vw, h / vh);
  const cx = (1 - (minX + maxX) / 2) * vw * scale + (w - vw * scale) / 2;
  const cy = ((minY + maxY) / 2) * vh * scale + (h - vh * scale) / 2;
  const diameter = Math.max((maxX - minX) * vw, (maxY - minY) * vh) * scale * 1.16;
  ring.style.left = `${cx}px`;
  ring.style.top = `${cy}px`;
  ring.style.width = ring.style.height = `${diameter}px`;
  ring.hidden = false;
}

function readSmile(run, now) {
  // 動画の同じフレームは再解析せず、判定は最大で毎秒約10回。
  if (now - run.lastInference < SAMPLE_MS - 2 || video.readyState < 2
      || run.lastVideoTime === video.currentTime) return;
  run.lastInference = now;
  run.lastVideoTime = video.currentTime;
  videoTimestamp = Math.max(now, videoTimestamp + 0.01);
  const prediction = run.detector.detectForVideo(video, videoTimestamp);
  const points = prediction.faceLandmarks?.[0];
  const shapes = prediction.faceBlendshapes?.[0]?.categories;
  const left = shapes?.find(x => x.categoryName === "mouthSmileLeft")?.score;
  const right = shapes?.find(x => x.categoryName === "mouthSmileRight")?.score;

  if (!points?.length || !Number.isFinite(left) || !Number.isFinite(right)) {
    run.value = run.level = run.pendingLevel = null;
    return;
  }

  run.lastFace = now;
  // ゲーム用調整：左右平均の 0.05 を 0%、0.80 を 100% に対応させる。
  const raw = clamp(((left + right) / 2 - 0.05) / 0.75, 0, 1) * 100;
  run.value = run.value === null ? raw : run.value * 0.65 + raw * 0.35;

  let proposed = run.level;
  if (proposed === null) {
    proposed = Math.min(4, Math.floor(run.value / 20));
    run.level = proposed;
  } else {
    // 境界付近で色や音が連続して切り替わらないようにする。
    while (proposed < 4 && run.value >= LEVELS[proposed + 1].min + 3) proposed++;
    while (proposed > 0 && run.value < LEVELS[proposed].min - 3) proposed--;
    if (proposed === run.level) {
      run.pendingLevel = null;
    } else if (run.pendingLevel !== proposed) {
      run.pendingLevel = proposed;
      run.pendingSince = now;
    } else if (now - run.pendingSince >= 180) {
      levelSound(run, proposed > run.level);
      run.level = proposed;
      run.pendingLevel = null;
    }
  }
  placeRing(points);
}

function update(run, now) {
  if (active !== run) return;
  const elapsed = Math.max(0, now - run.start);
  if (elapsed >= DURATION) {
    finish(run);
    return;
  }

  const seconds = Math.ceil((DURATION - elapsed) / 1000);
  if (seconds !== run.seconds) {
    run.seconds = seconds;
    timer.textContent = `${seconds}秒`;
    timer.classList.toggle("urgent", seconds <= 5);
  }
  count.hidden = elapsed >= 650;

  // 5・4・3秒は1秒間隔、最後の2秒は0.5秒間隔。
  if (elapsed >= run.nextTick) {
    note(run, seconds <= 2 ? 1046 : 784, 0, 0.1, 0.11, "triangle");
    const interval = elapsed >= 28_000 ? 500 : 1000;
    run.nextTick = (Math.floor(elapsed / interval) + 1) * interval;
  }

  try {
    readSmile(run, now);
  } catch (error) {
    console.error(error);
    fail(run, "笑顔判定を続けられませんでした。もう一度お試しください。");
    return;
  }

  const visible = run.value !== null && now - run.lastFace <= 450;
  if (!visible) {
    run.value = run.level = run.pendingLevel = null;
    ring.hidden = true;
    feedback.style.removeProperty("--level");
    feedback.textContent = "顔をカメラに向けてね";
  } else {
    const level = LEVELS[run.level];
    ring.style.setProperty("--level", level.color);
    feedback.style.setProperty("--level", level.color);
    feedback.textContent = `${level.text}　${Math.round(run.value)}%`;
  }

  // 0.1秒ごとの時間枠に記録。処理できなかった時間は欠測のまま。
  const slot = Math.floor(elapsed / SAMPLE_MS);
  run.samples[slot] = visible ? run.value : null;
  run.frame = requestAnimationFrame(t => update(run, t));
}

function finish(run) {
  stop(run);
  const samples = Array.from(
    { length: DURATION / SAMPLE_MS }, (_, i) => run.samples[i] ?? null
  );
  const valid = samples.filter(Number.isFinite);
  const average = valid.length
    ? Math.round(valid.reduce((sum, value) => sum + value, 0) / valid.length)
    : null;
  lastRun = { samples, average };
  $("score").textContent = average === null ? "計測できませんでした" : `${average}%`;
  $("coverage").textContent = valid.length
    ? `顔を計測できた時間：約 ${(valid.length / 10).toFixed(1)} 秒 / 30 秒`
    : "顔がカメラに映る位置で、もう一度チャレンジしてね。";
  screen(result);
  drawChart();
  $("resultTitle").focus();
}

function drawChart() {
  if (!lastRun || result.hidden) return;
  const w = chart.clientWidth, h = chart.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  chart.width = Math.round(w * dpr);
  chart.height = Math.round(h * dpr);
  const ctx = chart.getContext("2d");
  ctx.scale(dpr, dpr);

  const left = 45, right = w - 12, top = 25, bottom = h - 37;
  const x = s => left + s / 30 * (right - left);
  const y = score => bottom - score / 100 * (bottom - top);
  ctx.font = "12px system-ui, sans-serif";
  ctx.fillStyle = "#48304f";
  ctx.fillText("笑顔の割合（%）", left, 14);

  for (let v = 0; v <= 100; v += 25) {
    ctx.strokeStyle = "#e9dce7";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, y(v));
    ctx.lineTo(right, y(v));
    ctx.stroke();
    ctx.textAlign = "right";
    ctx.fillText(String(v), left - 7, y(v) + 4);
  }
  ctx.strokeStyle = "#8a7389";
  ctx.beginPath();
  ctx.moveTo(left, top);
  ctx.lineTo(left, bottom);
  ctx.lineTo(right, bottom);
  ctx.stroke();

  ctx.textAlign = "center";
  for (let s = 0; s <= 30; s += 5) {
    ctx.fillText(String(s), x(s), bottom + 16);
  }
  ctx.fillText("時間（秒）", (left + right) / 2, h - 4);

  ctx.strokeStyle = "#c82e74";
  ctx.fillStyle = "#c82e74";
  ctx.lineWidth = 2.5;
  ctx.lineJoin = "round";
  ctx.beginPath();
  let connected = false;
  const starts = [];
  lastRun.samples.forEach((v, i) => {
    if (v === null) {
      connected = false;
      return;
    }
    const t = x(i * SAMPLE_MS / 1000);
    if (connected) ctx.lineTo(t, y(v));
    else {
      ctx.moveTo(t, y(v));
      starts.push([t, y(v)]);
    }
    connected = true;
  });
  ctx.stroke();
  for (const [px, py] of starts) {
    ctx.beginPath();
    ctx.arc(px, py, 1.5, 0, 2 * Math.PI);
    ctx.fill();
  }

  chart.setAttribute("aria-label", lastRun.average === null
    ? "笑顔スコアの推移。計測できたデータはありません。"
    : `笑顔スコアの推移。平均${lastRun.average}%。横軸は0秒から30秒。`);
}

$("start").addEventListener("click", startGame);
$("retry").addEventListener("click", startGame);
$("quit").addEventListener("click", () => {
  if (active) stop(active);
  screen(home);
  $("start").focus();
});
window.addEventListener("resize", drawChart);

function pauseForSafety() {
  if (active) fail(active, "画面を離れたため中断しました。もう一度スタートしてください。");
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) pauseForSafety();
});
window.addEventListener("pagehide", pauseForSafety);