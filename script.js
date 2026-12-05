(() => {
  'use strict';

  // -------------------- Application State --------------------
  const state = {
    config: null,
    supabase: null,
    session: null,
    user: null,
    currentAudio: {
      blob: null,
      fileName: null,
      mimeType: null,
      durationSeconds: null,
      sourceType: null, // 'upload' | 'recording'
      objectUrl: null,
    },
    currentReport: null,
    historyItems: [],
    recorder: {
      mediaRecorder: null,
      stream: null,
      chunks: [],
      audioCtx: null,
      analyser: null,
      rafId: null,
      timerId: null,
      startedAt: 0,
    },
  };

  const PROTECTED_ROUTES = new Set(['dashboard', 'scanner', 'results', 'history', 'profile']);
  const ALLOWED_EXTENSIONS = ['.wav', '.mp3', '.ogg', '.flac', '.webm', '.m4a'];
  const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

  // -------------------- Utilities --------------------
  const $ = (id) => document.getElementById(id);

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(message, type = 'info') {
    const container = $('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 4200);
  }

  function formatDuration(seconds) {
    if (seconds === null || seconds === undefined || Number.isNaN(Number(seconds))) return '--:--';
    const total = Math.max(0, Math.round(Number(seconds)));
    const mins = String(Math.floor(total / 60)).padStart(2, '0');
    const secs = String(total % 60).padStart(2, '0');
    return `${mins}:${secs}`;
  }

  function formatBytes(bytes) {
    if (!bytes && bytes !== 0) return '--';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatDate(iso) {
    if (!iso) return '--';
    try {
      return new Date(iso).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      });
    } catch {
      return iso;
    }
  }

  function statusBadgeHtml(status) {
    const s = (status || 'inconclusive').toLowerCase();
    const label = s === 'genuine' ? 'Genuine' : s === 'suspicious' ? 'Suspicious' : 'Inconclusive';
    return `<span class="status-badge status-${escapeHtml(s)}">${escapeHtml(label)}</span>`;
  }

  function getAuthToken() {
    return state.session?.access_token || null;
  }

  async function apiFetch(path, options = {}) {
    const headers = new Headers(options.headers || {});
    const token = getAuthToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);

    const response = await fetch(path, { ...options, headers });
    let data = null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      data = await response.json();
    } else {
      const text = await response.text();
      data = { detail: text || `HTTP ${response.status}` };
    }

    if (!response.ok) {
      const errMsg = data?.detail || data?.message || `Request failed (${response.status})`;
      throw new Error(errMsg);
    }
    return data;
  }

  // -------------------- Initialization & Auth --------------------
  async function initApp() {
    bindEvents();

    try {
      state.config = await apiFetch('/api/config');
    } catch (err) {
      showConfigBanner(`Unable to reach FastAPI backend (/api/config): ${err.message}`);
      navigateTo('landing');
      return;
    }

    if (!state.config.supabaseUrl || !state.config.supabaseAnonKey) {
      showConfigBanner(
        'Supabase environment variables (SUPABASE_URL, SUPABASE_ANON_KEY) are not configured on the server yet.'
      );
      navigateTo('landing');
      return;
    }

    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      showConfigBanner('Failed to load Supabase JS client from CDN. Check internet connectivity.');
      navigateTo('landing');
      return;
    }

    state.supabase = window.supabase.createClient(
      state.config.supabaseUrl,
      state.config.supabaseAnonKey
    );

    const { data } = await state.supabase.auth.getSession();
    state.session = data?.session || null;
    state.user = state.session?.user || null;
    updateAuthUI();

    state.supabase.auth.onAuthStateChange((_event, session) => {
      state.session = session;
      state.user = session?.user || null;
      updateAuthUI();
    });

    const initialRoute = (window.location.hash || '#landing').replace('#', '');
    navigateTo(initialRoute || 'landing');
  }

  function showConfigBanner(text) {
    $('config-banner-text').textContent = text;
    $('config-banner').classList.remove('hidden');
  }

  function updateAuthUI() {
    const isAuthed = Boolean(state.session && state.user);
    document.querySelectorAll('.auth-only').forEach((el) => el.classList.toggle('hidden', !isAuthed));
    document.querySelectorAll('.public-only').forEach((el) => el.classList.toggle('hidden', isAuthed));

    if (isAuthed) {
      const displayName =
        state.user.user_metadata?.full_name ||
        state.user.email?.split('@')[0] ||
        'Analyst';
      $('dash-user-name').textContent = displayName;
    }
  }

  // -------------------- Router --------------------
  function navigateTo(routeName) {
    let target = routeName || 'landing';
    const validRoutes = ['landing', 'login', 'register', 'dashboard', 'scanner', 'results', 'history', 'profile'];
    if (!validRoutes.includes(target)) target = 'landing';

    if (PROTECTED_ROUTES.has(target) && !state.session) {
      showToast('Please log in to access that page.', 'error');
      target = 'login';
    }

    if ((target === 'login' || target === 'register') && state.session) {
      target = 'dashboard';
    }

    document.querySelectorAll('.page').forEach((sec) => {
      sec.classList.toggle('hidden', sec.id !== `page-${target}`);
      sec.classList.toggle('active', sec.id === `page-${target}`);
    });

    document.querySelectorAll('.nav-link').forEach((link) => {
      link.classList.toggle('active', link.dataset.route === target);
    });

    // Close mobile nav
    $('nav-links').classList.remove('open');
    $('mobile-menu-btn').setAttribute('aria-expanded', 'false');

    if (window.location.hash !== `#${target}`) {
      history.replaceState(null, '', `#${target}`);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });

    // Trigger route data loaders
    if (target === 'dashboard') loadDashboard();
    if (target === 'history') loadHistory();
    if (target === 'profile') loadProfile();
    if (target === 'results') renderResultsPage();
  }

  // -------------------- Auth Handlers --------------------
  async function handleLogin(e) {
    e.preventDefault();
    const errEl = $('login-error');
    errEl.classList.add('hidden');

    if (!state.supabase) {
      errEl.textContent = 'Supabase is not configured on the server.';
      errEl.classList.remove('hidden');
      return;
    }

    const email = $('login-email').value.trim();
    const password = $('login-password').value;

    if (!email || !password) {
      errEl.textContent = 'Please enter both email and password.';
      errEl.classList.remove('hidden');
      return;
    }

    const btn = $('login-submit-btn');
    btn.disabled = true;
    btn.textContent = 'Signing in...';

    try {
      const { data, error } = await state.supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      state.session = data.session;
      state.user = data.user;
      updateAuthUI();
      showToast('Signed in successfully.', 'success');
      navigateTo('dashboard');
    } catch (err) {
      errEl.textContent = err.message || 'Login failed.';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign In';
    }
  }

  async function handleRegister(e) {
    e.preventDefault();
    const errEl = $('register-error');
    const okEl = $('register-success');
    errEl.classList.add('hidden');
    okEl.classList.add('hidden');

    if (!state.supabase) {
      errEl.textContent = 'Supabase is not configured on the server.';
      errEl.classList.remove('hidden');
      return;
    }

    const fullName = $('reg-name').value.trim();
    const organization = $('reg-org').value.trim();
    const email = $('reg-email').value.trim();
    const password = $('reg-password').value;
    const confirm = $('reg-confirm').value;

    if (fullName.length < 2) {
      errEl.textContent = 'Please enter your full name.';
      errEl.classList.remove('hidden');
      return;
    }
    if (password.length < 8) {
      errEl.textContent = 'Password must be at least 8 characters long.';
      errEl.classList.remove('hidden');
      return;
    }
    if (password !== confirm) {
      errEl.textContent = 'Passwords do not match.';
      errEl.classList.remove('hidden');
      return;
    }

    const btn = $('register-submit-btn');
    btn.disabled = true;
    btn.textContent = 'Creating account...';

    try {
      const { data, error } = await state.supabase.auth.signUp({
        email,
        password,
        options: {
          data: {
            full_name: fullName,
            organization,
          },
        },
      });
      if (error) throw error;

      if (data.session) {
        state.session = data.session;
        state.user = data.user;
        updateAuthUI();
        showToast('Account created and signed in.', 'success');
        navigateTo('dashboard');
      } else {
        okEl.textContent =
          'Account created! Please check your inbox and verify your email address before signing in.';
        okEl.classList.remove('hidden');
        $('register-form').reset();
      }
    } catch (err) {
      errEl.textContent = err.message || 'Registration failed.';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create Account';
    }
  }

  async function handleLogout() {
    stopRecordingCleanup();
    clearSelectedAudio();
    if (state.supabase) {
      await state.supabase.auth.signOut();
    }
    state.session = null;
    state.user = null;
    state.currentReport = null;
    updateAuthUI();
    showToast('You have been logged out.');
    navigateTo('landing');
  }

  // -------------------- Dashboard --------------------
  async function loadDashboard() {
    try {
      const data = await apiFetch('/api/dashboard');
      $('kpi-total').textContent = data.total_scans ?? 0;
      $('kpi-genuine').textContent = data.genuine_count ?? 0;
      $('kpi-suspicious').textContent = data.suspicious_count ?? 0;
      $('kpi-avg-risk').textContent = `${Math.round(data.avg_risk_score ?? 0)}%`;
      $('kpi-inconclusive-sub').textContent = `${data.inconclusive_count ?? 0} Inconclusive`;

      drawDonutChart(
        data.genuine_count || 0,
        data.suspicious_count || 0,
        data.inconclusive_count || 0
      );
      drawTrendChart(data.trend || []);
      renderRecentScans(data.recent_scans || []);
    } catch (err) {
      showToast(`Dashboard load error: ${err.message}`, 'error');
    }
  }

  function drawDonutChart(genuine, suspicious, inconclusive) {
    const canvas = $('dash-donut-chart');
    const ctx = canvas.getContext('2d');
    const total = genuine + suspicious + inconclusive;
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    const radius = 78;
    const thickness = 22;

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const segments = [
      { label: 'Genuine', value: genuine, color: '#10b981' },
      { label: 'Suspicious', value: suspicious, color: '#ef4444' },
      { label: 'Inconclusive', value: inconclusive, color: '#f59e0b' },
    ];

    if (total === 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
      ctx.lineWidth = thickness;
      ctx.stroke();
    } else {
      let startAngle = -Math.PI / 2;
      segments.forEach((seg) => {
        if (seg.value <= 0) return;
        const slice = (seg.value / total) * Math.PI * 2;
        ctx.beginPath();
        ctx.arc(cx, cy, radius, startAngle, startAngle + slice);
        ctx.strokeStyle = seg.color;
        ctx.lineWidth = thickness;
        ctx.stroke();
        startAngle += slice;
      });
    }

    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 24px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(total), cx, cy - 6);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '500 12px Inter, sans-serif';
    ctx.fillText('Total Scans', cx, cy + 16);

    $('dash-donut-legend').innerHTML = segments
      .map(
        (s) =>
          `<span class="legend-item"><span class="legend-dot" style="background:${s.color}"></span>${s.label} (${s.value})</span>`
      )
      .join('');
  }

  function drawTrendChart(trend) {
    const canvas = $('dash-trend-chart');
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 12px Inter, sans-serif';
    ctx.fillText('Recent Risk Scores (0-100)', 8, 18);

    if (!trend.length) {
      ctx.fillStyle = '#64748b';
      ctx.font = '400 13px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Run scans to see your risk score history', w / 2, h / 2);
      ctx.textAlign = 'left';
      return;
    }

    const items = trend.slice(-10);
    const padLeft = 34;
    const padBottom = 26;
    const padTop = 32;
    const chartW = w - padLeft - 14;
    const chartH = h - padTop - padBottom;

    // Grid lines
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    [0, 50, 100].forEach((val) => {
      const y = padTop + chartH - (val / 100) * chartH;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(w - 10, y);
      ctx.stroke();
      ctx.fillStyle = '#64748b';
      ctx.font = '11px JetBrains Mono, monospace';
      ctx.fillText(String(val), 4, y + 4);
    });

    const slotW = chartW / items.length;
    const barW = Math.min(28, slotW * 0.62);

    items.forEach((item, idx) => {
      const score = Math.max(0, Math.min(100, Number(item.risk_score || 0)));
      const barH = Math.max(4, (score / 100) * chartH);
      const x = padLeft + idx * slotW + (slotW - barW) / 2;
      const y = padTop + chartH - barH;

      ctx.fillStyle =
        item.status === 'suspicious'
          ? '#ef4444'
          : item.status === 'genuine'
            ? '#10b981'
            : '#f59e0b';
      ctx.fillRect(x, y, barW, barH);

      ctx.fillStyle = '#cbd5e1';
      ctx.font = '10px JetBrains Mono, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`${score}`, x + barW / 2, y - 5);
    });
    ctx.textAlign = 'left';
  }

  function renderRecentScans(scans) {
    const tbody = $('dash-recent-tbody');
    const emptyEl = $('dash-recent-empty');
    const wrapEl = $('dash-recent-wrap');

    if (!scans.length) {
      emptyEl.classList.remove('hidden');
      wrapEl.classList.add('hidden');
      tbody.innerHTML = '';
      return;
    }

    emptyEl.classList.add('hidden');
    wrapEl.classList.remove('hidden');
    tbody.innerHTML = scans
      .map(
        (scan) => `
      <tr>
        <td><strong>${escapeHtml(scan.file_name)}</strong></td>
        <td class="mono-tag">${escapeHtml(scan.source_type || 'upload')}</td>
        <td>${escapeHtml(formatDate(scan.created_at))}</td>
        <td><strong>${escapeHtml(scan.risk_score)}/100</strong></td>
        <td>${statusBadgeHtml(scan.status)}</td>
        <td>
          <button type="button" class="btn btn-outline btn-sm view-report-btn" data-id="${escapeHtml(scan.id)}">View Report</button>
        </td>
      </tr>`
      )
      .join('');
  }

  // -------------------- Audio Scanner & Recorder --------------------
  function switchScannerTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    $('panel-upload').classList.toggle('hidden', tabName !== 'upload');
    $('panel-record').classList.toggle('hidden', tabName !== 'record');
  }

  function validateClientFile(file) {
    const lower = (file.name || '').toLowerCase();
    const validExt = ALLOWED_EXTENSIONS.some((ext) => lower.endsWith(ext));
    const validMime = (file.type || '').startsWith('audio/');
    if (!validExt && !validMime) {
      throw new Error('Unsupported file format. Please upload WAV, MP3, OGG, FLAC, or WebM audio.');
    }
    if (file.size <= 0) {
      throw new Error('The selected audio file is empty.');
    }
    if (file.size > MAX_FILE_BYTES) {
      throw new Error('File exceeds the 10 MB limit.');
    }
  }

  async function setSelectedAudio(blob, fileName, sourceType) {
    clearSelectedAudio();
    $('scanner-error').classList.add('hidden');

    const objectUrl = URL.createObjectURL(blob);
    state.currentAudio = {
      blob,
      fileName,
      mimeType: blob.type || 'audio/wav',
      durationSeconds: null,
      sourceType,
      objectUrl,
    };

    const player = $('audio-player');
    player.src = objectUrl;

    $('preview-source-badge').textContent =
      sourceType === 'recording' ? 'Microphone Recording' : 'Uploaded Audio';
    $('preview-filename').textContent = fileName;
    $('preview-meta').textContent = `Duration: calculating... • Size: ${formatBytes(blob.size)}`;
    $('audio-preview-box').classList.remove('hidden');

    try {
      const decoded = await decodeAndDrawWaveform(blob);
      state.currentAudio.durationSeconds = decoded.duration;
      $('preview-meta').textContent =
        `Duration: ${formatDuration(decoded.duration)} (${decoded.duration.toFixed(1)}s) • Size: ${formatBytes(blob.size)}`;
    } catch {
      // Fallback to HTMLAudioElement metadata duration if decodeAudioData fails on unusual codec
      player.addEventListener(
        'loadedmetadata',
        () => {
          if (Number.isFinite(player.duration)) {
            state.currentAudio.durationSeconds = player.duration;
            $('preview-meta').textContent =
              `Duration: ${formatDuration(player.duration)} (${player.duration.toFixed(1)}s) • Size: ${formatBytes(blob.size)}`;
          }
        },
        { once: true }
      );
    }
  }

  function clearSelectedAudio() {
    if (state.currentAudio.objectUrl) {
      URL.revokeObjectURL(state.currentAudio.objectUrl);
    }
    state.currentAudio = {
      blob: null,
      fileName: null,
      mimeType: null,
      durationSeconds: null,
      sourceType: null,
      objectUrl: null,
    };
    const player = $('audio-player');
    player.pause();
    player.removeAttribute('src');
    player.load();
    $('scanner-file-input').value = '';
    $('audio-preview-box').classList.add('hidden');
    $('scanner-error').classList.add('hidden');
  }

  async function decodeAndDrawWaveform(blob) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    try {
      const arrayBuf = await blob.arrayBuffer();
      const audioBuf = await ctx.decodeAudioData(arrayBuf);
      drawStaticWaveform(audioBuf);
      return { duration: audioBuf.duration, audioBuf };
    } finally {
      await ctx.close();
    }
  }

  function drawStaticWaveform(audioBuffer) {
    const canvas = $('static-waveform');
    const ctx = canvas.getContext('2d');
    const data = audioBuffer.getChannelData(0);
    const w = canvas.width;
    const h = canvas.height;
    const step = Math.max(1, Math.floor(data.length / 110));
    const barCount = Math.floor(data.length / step);
    const slotW = w / barCount;

    ctx.clearRect(0, 0, w, h);
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, '#3b82f6');
    grad.addColorStop(1, '#8b5cf6');
    ctx.fillStyle = grad;

    for (let i = 0; i < barCount; i++) {
      let peak = 0;
      for (let j = 0; j < step; j++) {
        const val = Math.abs(data[i * step + j] || 0);
        if (val > peak) peak = val;
      }
      const barH = Math.max(4, peak * (h - 14));
      const x = i * slotW;
      const y = (h - barH) / 2;
      ctx.fillRect(x, y, Math.max(2, slotW * 0.68), barH);
    }
  }

  async function startRecording() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      showToast('Browser microphone recording (MediaRecorder API) is not supported here.', 'error');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mediaRecorder = new MediaRecorder(stream);
      const chunks = [];

      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };

      mediaRecorder.onstop = async () => {
        stopRecordingCleanup(false);
        const rawBlob = new Blob(chunks, { type: mediaRecorder.mimeType || 'audio/webm' });
        if (rawBlob.size === 0) {
          showToast('Recording was empty. Please try again.', 'error');
          return;
        }
        try {
          const wavBlob = await convertBlobToWav16k(rawBlob);
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          await setSelectedAudio(wavBlob, `mic-recording-${timestamp}.wav`, 'recording');
        } catch {
          // Fallback to raw MediaRecorder blob if browser cannot decode
          const ext = (rawBlob.type || '').includes('ogg') ? 'ogg' : 'webm';
          await setSelectedAudio(rawBlob, `mic-recording.${ext}`, 'recording');
        }
      };

      // Live Waveform Visualizer
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const audioCtx = new AudioCtx();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      state.recorder = {
        mediaRecorder,
        stream,
        chunks,
        audioCtx,
        analyser,
        rafId: null,
        timerId: null,
        startedAt: Date.now(),
      };

      mediaRecorder.start(200);
      $('rec-indicator').classList.add('recording');
      $('rec-status-text').textContent = 'Recording Live Audio...';
      $('start-rec-btn').classList.add('hidden');
      $('stop-rec-btn').classList.remove('hidden');

      state.recorder.timerId = setInterval(() => {
        const elapsed = (Date.now() - state.recorder.startedAt) / 1000;
        $('rec-timer').textContent = formatDuration(elapsed);
        if (elapsed >= 45) stopRecording(); // Prevent overly huge recordings
      }, 250);

      drawLiveWaveform();
    } catch (err) {
      showToast(`Microphone access denied or unavailable: ${err.message}`, 'error');
    }
  }

  function drawLiveWaveform() {
    const { analyser } = state.recorder;
    if (!analyser) return;
    const canvas = $('live-waveform');
    const ctx = canvas.getContext('2d');
    const bufferLen = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLen);

    const render = () => {
      if (!state.recorder.analyser) return;
      analyser.getByteTimeDomainData(dataArray);
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#60a5fa';
      ctx.beginPath();

      const sliceWidth = canvas.width / bufferLen;
      let x = 0;
      for (let i = 0; i < bufferLen; i++) {
        const v = dataArray[i] / 128.0;
        const y = (v * canvas.height) / 2;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        x += sliceWidth;
      }
      ctx.lineTo(canvas.width, canvas.height / 2);
      ctx.stroke();
      state.recorder.rafId = requestAnimationFrame(render);
    };
    render();
  }

  function stopRecording() {
    const rec = state.recorder.mediaRecorder;
    if (rec && rec.state !== 'inactive') {
      rec.stop();
    } else {
      stopRecordingCleanup();
    }
  }

  function stopRecordingCleanup(stopRecorder = true) {
    if (stopRecorder && state.recorder.mediaRecorder?.state === 'recording') {
      try { state.recorder.mediaRecorder.stop(); } catch { /* ignore */ }
    }
    if (state.recorder.rafId) cancelAnimationFrame(state.recorder.rafId);
    if (state.recorder.timerId) clearInterval(state.recorder.timerId);
    if (state.recorder.stream) {
      state.recorder.stream.getTracks().forEach((t) => t.stop());
    }
    if (state.recorder.audioCtx && state.recorder.audioCtx.state !== 'closed') {
      state.recorder.audioCtx.close().catch(() => {});
    }
    state.recorder.analyser = null;
    state.recorder.stream = null;
    $('rec-indicator').classList.remove('recording');
    $('rec-status-text').textContent = 'Microphone Ready';
    $('start-rec-btn').classList.remove('hidden');
    $('stop-rec-btn').classList.add('hidden');
  }

  // Convert recorded audio into clean 16kHz mono 16-bit PCM WAV for anti-spoofing models
  async function convertBlobToWav16k(blob) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const decodeCtx = new AudioCtx();
    try {
      const buf = await blob.arrayBuffer();
      const decoded = await decodeCtx.decodeAudioData(buf);
      const targetRate = 16000;
      const frameCount = Math.max(1, Math.ceil(decoded.duration * targetRate));
      const offline = new OfflineAudioContext(1, frameCount, targetRate);
      const source = offline.createBufferSource();
      source.buffer = decoded;
      source.connect(offline.destination);
      source.start(0);
      const rendered = await offline.startRendering();
      const samples = rendered.getChannelData(0);
      return encodePcmWav(samples, targetRate);
    } finally {
      await decodeCtx.close();
    }
  }

  function encodePcmWav(samples, sampleRate) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, samples.length * 2, true);

    let offset = 44;
    for (let i = 0; i < samples.length; i++, offset += 2) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([view], { type: 'audio/wav' });
  }

  async function analyzeCurrentAudio() {
    if (!state.currentAudio.blob) {
      showToast('Please upload or record audio first.', 'error');
      return;
    }

    const errBox = $('scanner-error');
    errBox.classList.add('hidden');
    $('scanner-loading').classList.remove('hidden');
    $('analyze-btn').disabled = true;
    $('scanner-loading-step').textContent =
      'Validating audio, running hosted AI anti-spoofing inference, and saving report...';

    try {
      const formData = new FormData();
      formData.append('file', state.currentAudio.blob, state.currentAudio.fileName);
      formData.append('source_type', state.currentAudio.sourceType || 'upload');
      if (state.currentAudio.durationSeconds !== null) {
        formData.append('duration_seconds', state.currentAudio.durationSeconds.toFixed(2));
      }

      const report = await apiFetch('/api/analyze', {
        method: 'POST',
        body: formData,
      });

      state.currentReport = report;
      showToast('Voice analysis complete.', 'success');
      navigateTo('results');
    } catch (err) {
      errBox.textContent = `AI Analysis Error: ${err.message}`;
      errBox.classList.remove('hidden');
      showToast('Analysis could not complete. See details above.', 'error');
    } finally {
      $('scanner-loading').classList.add('hidden');
      $('analyze-btn').disabled = false;
    }
  }

  // -------------------- Results Page --------------------
  function renderResultsPage() {
    const report = state.currentReport;
    if (!report) {
      $('results-empty').classList.remove('hidden');
      $('results-content').classList.add('hidden');
      return;
    }

    $('results-empty').classList.add('hidden');
    $('results-content').classList.remove('hidden');

    const score = Math.max(0, Math.min(100, Number(report.risk_score ?? 0)));
    const status = (report.status || 'inconclusive').toLowerCase();

    // Risk Ring Animation
    const circumference = 2 * Math.PI * 52;
    const offset = circumference - (score / 100) * circumference;
    const ring = $('risk-ring-fill');
    ring.style.strokeDasharray = `${circumference}`;
    ring.style.strokeDashoffset = `${offset}`;
    ring.style.stroke =
      status === 'suspicious' ? '#ef4444' : status === 'genuine' ? '#10b981' : '#f59e0b';

    $('res-risk-score').textContent = String(score);

    const badge = $('res-status-badge');
    badge.className = `status-badge status-${status}`;
    badge.textContent =
      status === 'suspicious'
        ? 'Suspicious • Potential AI Clone'
        : status === 'genuine'
          ? 'Genuine • Likely Human Speech'
          : 'Inconclusive • Verification Needed';

    $('res-headline').textContent =
      status === 'suspicious'
        ? 'Synthetic or Cloned Speech Indicators Detected'
        : status === 'genuine'
          ? 'No Strong AI Spoofing Artifacts Detected'
          : 'Signal Margin Too Narrow for High-Confidence Call';

    $('res-summary').textContent = report.summary || '';
    $('res-confidence').textContent = `${Number(report.confidence || 0).toFixed(1)}%`;
    $('res-model-id').textContent = report.model_id || 'Pretrained Anti-Spoofing Model';

    const meta = report.audio_metadata || {};
    const detailItems = [
      ['File Name', report.file_name || '--'],
      ['Source', report.source_type === 'recording' ? 'Browser Microphone' : 'File Upload'],
      ['Duration', report.duration_seconds ? `${Number(report.duration_seconds).toFixed(2)} sec` : 'Unknown'],
      ['File Size', formatBytes(report.file_size_bytes)],
      ['Format', meta.format || report.mime_type || '--'],
      ['Sample Rate', meta.sample_rate_hz ? `${meta.sample_rate_hz} Hz` : 'Auto-resampled by model'],
      ['Channels', meta.channels ? String(meta.channels) : '--'],
      ['Analyzed At', formatDate(report.created_at)],
    ];

    $('res-audio-details').innerHTML = detailItems
      .map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`)
      .join('');

    const preds = Array.isArray(report.raw_predictions) ? report.raw_predictions : [];
    $('res-class-bars').innerHTML = preds.length
      ? preds
          .map((p) => {
            const pct = Math.round(Number(p.score || 0) * 1000) / 10;
            return `
            <div>
              <div class="class-bar-head">
                <strong>${escapeHtml(String(p.label || 'class').toUpperCase())}</strong>
                <span class="mono-tag">${pct.toFixed(1)}%</span>
              </div>
              <div class="bar-track">
                <div class="bar-fill" style="width:${Math.min(100, Math.max(0, pct))}%"></div>
              </div>
            </div>`;
          })
          .join('')
      : '<p class="muted-text">No raw prediction classes stored.</p>';

    const actions = Array.isArray(report.recommended_actions) ? report.recommended_actions : [];
    $('res-actions-list').innerHTML = actions.map((a) => `<li>${escapeHtml(a)}</li>`).join('');

    if (report.disclaimer) {
      $('res-disclaimer').textContent = report.disclaimer;
    }
  }

  function downloadJsonReport() {
    if (!state.currentReport) return;
    const blob = new Blob([JSON.stringify(state.currentReport, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `echoshield-report-${state.currentReport.id || 'scan'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // -------------------- History Page --------------------
  async function loadHistory() {
    $('history-loading').classList.remove('hidden');
    try {
      const data = await apiFetch('/api/history');
      state.historyItems = data.scans || [];
      renderHistoryTable();
    } catch (err) {
      showToast(`Failed to load history: ${err.message}`, 'error');
    } finally {
      $('history-loading').classList.add('hidden');
    }
  }

  function renderHistoryTable() {
    const query = ($('history-search').value || '').trim().toLowerCase();
    const filter = $('history-filter').value;

    const filtered = state.historyItems.filter((item) => {
      const matchesName = (item.file_name || '').toLowerCase().includes(query);
      const matchesStatus = filter === 'all' || (item.status || '').toLowerCase() === filter;
      return matchesName && matchesStatus;
    });

    const tbody = $('history-tbody');
    const emptyEl = $('history-empty');
    const wrapEl = $('history-table-wrap');

    if (!filtered.length) {
      emptyEl.classList.remove('hidden');
      wrapEl.classList.add('hidden');
      tbody.innerHTML = '';
      return;
    }

    emptyEl.classList.add('hidden');
    wrapEl.classList.remove('hidden');
    tbody.innerHTML = filtered
      .map(
        (item) => `
      <tr>
        <td><strong>${escapeHtml(item.file_name)}</strong></td>
        <td>${escapeHtml(formatDate(item.created_at))}</td>
        <td class="mono-tag">${item.duration_seconds ? `${Number(item.duration_seconds).toFixed(1)}s` : '--'}</td>
        <td><strong>${escapeHtml(item.risk_score)}/100</strong></td>
        <td>${statusBadgeHtml(item.status)}</td>
        <td>
          <div class="table-actions">
            <button type="button" class="btn btn-outline btn-sm view-report-btn" data-id="${escapeHtml(item.id)}">View</button>
            <button type="button" class="btn btn-danger btn-sm delete-report-btn" data-id="${escapeHtml(item.id)}">Delete</button>
          </div>
        </td>
      </tr>`
      )
      .join('');
  }

  async function openReportById(scanId) {
    try {
      const report = await apiFetch(`/api/history/${encodeURIComponent(scanId)}`);
      state.currentReport = report;
      navigateTo('results');
    } catch (err) {
      showToast(`Unable to load report: ${err.message}`, 'error');
    }
  }

  async function deleteReportById(scanId) {
    if (!window.confirm('Delete this scan report permanently from your history?')) return;
    try {
      await apiFetch(`/api/history/${encodeURIComponent(scanId)}`, { method: 'DELETE' });
      state.historyItems = state.historyItems.filter((s) => s.id !== scanId);
      if (state.currentReport?.id === scanId) state.currentReport = null;
      renderHistoryTable();
      showToast('Report deleted.', 'success');
    } catch (err) {
      showToast(`Delete failed: ${err.message}`, 'error');
    }
  }

  // -------------------- Profile Page --------------------
  async function loadProfile() {
    if (!state.user || !state.supabase) return;
    $('prof-email').value = state.user.email || '';
    $('prof-uid').textContent = state.user.id || '--';
    $('prof-created').textContent = formatDate(state.user.created_at);
    $('profile-msg').classList.add('hidden');

    const { data, error } = await state.supabase
      .from('user_profiles')
      .select('*')
      .eq('id', state.user.id)
      .maybeSingle();

    if (!error && data) {
      $('prof-name').value = data.full_name || '';
      $('prof-org').value = data.organization || '';
      $('prof-role').value = data.role || 'Security Analyst';
    } else {
      $('prof-name').value = state.user.user_metadata?.full_name || '';
      $('prof-org').value = state.user.user_metadata?.organization || '';
      $('prof-role').value = 'Security Analyst';
    }
  }

  async function saveProfile(e) {
    e.preventDefault();
    if (!state.user || !state.supabase) return;
    const msgEl = $('profile-msg');
    msgEl.classList.add('hidden');

    const fullName = $('prof-name').value.trim();
    const organization = $('prof-org').value.trim();
    const role = $('prof-role').value.trim() || 'Security Analyst';

    const btn = $('profile-save-btn');
    btn.disabled = true;
    btn.textContent = 'Saving...';

    try {
      const { error } = await state.supabase.from('user_profiles').upsert({
        id: state.user.id,
        email: state.user.email,
        full_name: fullName,
        organization,
        role,
        updated_at: new Date().toISOString(),
      });
      if (error) throw error;

      $('dash-user-name').textContent = fullName || state.user.email;
      msgEl.className = 'alert alert-success';
      msgEl.textContent = 'Profile updated successfully.';
      msgEl.classList.remove('hidden');
      showToast('Profile saved.', 'success');
    } catch (err) {
      msgEl.className = 'alert alert-error';
      msgEl.textContent = err.message || 'Could not update profile.';
      msgEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Save Changes';
    }
  }

  // -------------------- Event Binding --------------------
  function bindEvents() {
    // Route navigation clicks
    document.addEventListener('click', (e) => {
      const scrollEl = e.target.closest('[data-scroll]');
      if (scrollEl) {
        e.preventDefault();
        const sectionId = scrollEl.dataset.scroll;
        navigateTo('landing');
        setTimeout(() => {
          document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth' });
        }, 60);
        return;
      }

      const routeEl = e.target.closest('[data-route]');
      if (routeEl) {
        e.preventDefault();
        navigateTo(routeEl.dataset.route);
        return;
      }

      const viewBtn = e.target.closest('.view-report-btn');
      if (viewBtn) {
        openReportById(viewBtn.dataset.id);
        return;
      }

      const delBtn = e.target.closest('.delete-report-btn');
      if (delBtn) {
        deleteReportById(delBtn.dataset.id);
      }
    });

    window.addEventListener('hashchange', () => {
      const route = (window.location.hash || '#landing').replace('#', '');
      navigateTo(route);
    });

    // Mobile Menu
    $('mobile-menu-btn').addEventListener('click', () => {
      const links = $('nav-links');
      const open = links.classList.toggle('open');
      $('mobile-menu-btn').setAttribute('aria-expanded', String(open));
    });

    $('close-config-banner').addEventListener('click', () => {
      $('config-banner').classList.add('hidden');
    });

    // Hero CTA
    $('hero-start-btn').addEventListener('click', () => {
      navigateTo(state.session ? 'scanner' : 'register');
    });

    // Password toggles
    document.querySelectorAll('.toggle-pw').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = $(btn.dataset.target);
        const hidden = input.type === 'password';
        input.type = hidden ? 'text' : 'password';
        btn.textContent = hidden ? 'Hide' : 'Show';
      });
    });

    // Forms & Logout
    $('login-form').addEventListener('submit', handleLogin);
    $('register-form').addEventListener('submit', handleRegister);
    $('nav-logout-btn').addEventListener('click', handleLogout);
    $('profile-logout-btn').addEventListener('click', handleLogout);
    $('profile-form').addEventListener('submit', saveProfile);

    // Dashboard
    $('dash-refresh-btn').addEventListener('click', loadDashboard);

    // Quick Dashboard Dropzone -> opens Scanner
    setupDropzone('quick-dropzone', 'quick-file-input', async (file) => {
      try {
        validateClientFile(file);
        navigateTo('scanner');
        switchScannerTab('upload');
        await setSelectedAudio(file, file.name, 'upload');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Scanner Tabs & Dropzone
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchScannerTab(btn.dataset.tab));
    });

    setupDropzone('scanner-dropzone', 'scanner-file-input', async (file) => {
      try {
        validateClientFile(file);
        await setSelectedAudio(file, file.name, 'upload');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Recorder & Analysis Buttons
    $('start-rec-btn').addEventListener('click', startRecording);
    $('stop-rec-btn').addEventListener('click', stopRecording);
    $('delete-audio-btn').addEventListener('click', clearSelectedAudio);
    $('analyze-btn').addEventListener('click', analyzeCurrentAudio);

    // Results Actions
    $('download-json-btn').addEventListener('click', downloadJsonReport);
    $('print-report-btn').addEventListener('click', () => window.print());

    // History Filters
    $('history-search').addEventListener('input', renderHistoryTable);
    $('history-filter').addEventListener('change', renderHistoryTable);
    $('history-refresh-btn').addEventListener('click', loadHistory);
  }

  function setupDropzone(zoneId, inputId, onFileSelected) {
    const zone = $(zoneId);
    const input = $(inputId);
    if (!zone || !input) return;

    input.addEventListener('change', () => {
      if (input.files && input.files[0]) onFileSelected(input.files[0]);
    });

    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.classList.add('dragover');
    });

    zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));

    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      zone.classList.remove('dragover');
      if (e.dataTransfer?.files?.[0]) {
        onFileSelected(e.dataTransfer.files[0]);
      }
    });
  }

  document.addEventListener('DOMContentLoaded', initApp);
})();