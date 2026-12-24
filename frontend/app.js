document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('prompt-form');
  const promptInput = document.getElementById('prompt');
  const results = document.getElementById('results');
  const authPanel = document.getElementById('auth-panel');
  const billingPanel = document.getElementById('billing-panel');
  const accountPanel = document.getElementById('account-panel');
  const projectsList = document.getElementById('projects-list');
  const authForm = document.getElementById('auth-form');
  const authTitle = document.getElementById('auth-title');
  const authSubmit = document.getElementById('auth-submit');
  const authModeToggle = document.getElementById('auth-mode-toggle');
  const authStatus = document.getElementById('auth-status');
  const accountStatus = document.getElementById('account-status');
  const modelStatus = document.getElementById('model-status');
  const nameInput = document.getElementById('name');
  const checkoutForm = document.getElementById('checkout-form');
  const micStartButton = document.getElementById('mic-start');
  const micStopButton = document.getElementById('mic-stop');
  const micStatus = document.getElementById('mic-status');
  const micLevel = document.getElementById('mic-level');
  const cameraStartButton = document.getElementById('camera-start');
  const cameraStopButton = document.getElementById('camera-stop');
  const cameraStatus = document.getElementById('camera-status');
  const cameraPreview = document.getElementById('camera-preview');
  const activityStartButton = document.getElementById('activity-start');
  const activityStopButton = document.getElementById('activity-stop');
  const activityResetButton = document.getElementById('activity-reset');
  const activityMetrics = document.getElementById('activity-metrics');

  let token = localStorage.getItem('xai-token') || '';
  let microphoneStream;
  let audioContext;
  let audioFrame;
  let cameraStream;
  let activityCount = 0;
  let activityStartedAt = 0;
  let activityTimer;
  let isRegisterMode = true;

  function setAuthStatus(message, isError = false) {
    authStatus.textContent = message;
    authStatus.style.color = isError ? '#fda4af' : '#86efac';
  }

  function authHeaders(extra = {}) {
    const base = { 'Content-Type': 'application/json', ...extra };
    if (token) base['Authorization'] = `Bearer ${token}`;
    return base;
  }

  function showMessage(container, message) {
    const paragraph = document.createElement('p');
    paragraph.textContent = message;
    container.replaceChildren(paragraph);
  }

  async function getApiError(response, fallback) {
    const body = await response.text();
    try {
      return JSON.parse(body).error || fallback;
    } catch {
      return body || fallback;
    }
  }

  async function checkModelConfiguration() {
    try {
      const response = await fetch('/api/health');
      if (!response.ok) throw new Error(`Status request failed (${response.status})`);
      const status = await response.json();
      modelStatus.textContent = status.aiConfigured
        ? 'AI model is configured. Sign in to build an app.'
        : 'AI model is not configured. The site owner must set AI_API_KEY on the server.';
      modelStatus.dataset.ready = String(Boolean(status.aiConfigured));
    } catch (error) {
      modelStatus.textContent = `Unable to check AI model configuration: ${error.message}`;
      modelStatus.dataset.ready = 'false';
    }
  }

  function setAuthMode(registerMode) {
    isRegisterMode = registerMode;
    authTitle.textContent = registerMode ? 'Create an account' : 'Sign in';
    authSubmit.textContent = registerMode ? 'Create account' : 'Sign in';
    authModeToggle.textContent = registerMode
      ? 'Already have an account? Sign in'
      : 'Need an account? Create one';
    nameInput.required = registerMode;
    document.getElementById('name-label').hidden = !registerMode;
    nameInput.hidden = !registerMode;
    document.getElementById('password').autocomplete = registerMode ? 'new-password' : 'current-password';
    setAuthStatus(registerMode ? 'Create an account to begin.' : 'Sign in to your account.');
  }

  function addGeneratedFiles(container, files) {
    const heading = document.createElement('h3');
    heading.textContent = 'Generated app files';
    const description = document.createElement('p');
    description.textContent = 'Download these files into the same folder and host them as a static website.';
    container.append(heading, description);

    for (const [filename, content] of Object.entries(files)) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = filename;
      const preview = document.createElement('pre');
      preview.textContent = content;
      const download = document.createElement('button');
      download.type = 'button';
      download.textContent = `Download ${filename}`;
      download.addEventListener('click', () => {
        const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
      details.append(summary, download, preview);
      container.append(details);
    }
  }

  async function loadProjects() {
    try {
      const response = await fetch('/api/projects', {
        headers: authHeaders()
      });
      if (!response.ok) {
        // show friendly message if unauthorized or other error
        if (response.status === 401) {
          const item = document.createElement('li');
          item.textContent = 'Please sign in to see projects.';
          projectsList.replaceChildren(item);
          return;
        }
        throw new Error(`Failed to load projects (${response.status})`);
      }
      const json = await response.json();
      if (!json.projects || !json.projects.length) {
        const item = document.createElement('li');
        item.textContent = 'No projects yet.';
        projectsList.replaceChildren(item);
        return;
      }
      const items = json.projects.map(project => {
        const item = document.createElement('li');
        const title = document.createElement('strong');
        title.textContent = project.title;
        item.append(title, document.createElement('br'), document.createTextNode(project.prompt));
        if (project.files) {
          const openFiles = document.createElement('button');
          openFiles.type = 'button';
          openFiles.textContent = 'View saved app files';
          openFiles.addEventListener('click', () => {
            const heading = document.createElement('h2');
            heading.textContent = project.title;
            results.replaceChildren(heading);
            addGeneratedFiles(results, project.files);
          });
          item.append(document.createElement('br'), openFiles);
        }
        return item;
      });
      projectsList.replaceChildren(...items);
    } catch (error) {
      const item = document.createElement('li');
      item.textContent = `Unable to load projects: ${error.message}`;
      projectsList.replaceChildren(item);
    }
  }

  async function saveProject(project) {
    try {
      const response = await fetch('/api/projects', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(project)
      });
      if (!response.ok) {
        throw new Error(await getApiError(response, 'Failed to save project'));
      }
      const json = await response.json();
      if (json.project) {
        await loadProjects();
      }
    } catch (err) {
      showMessage(results, `Save project failed: ${err.message}`);
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const prompt = promptInput.value.trim();
    if (!prompt) {
      showMessage(results, 'Describe the app you want to build.');
      promptInput.focus();
      return;
    }

    showMessage(results, 'Building your app...');
    const submitButton = form.querySelector('button[type="submit"]');
    submitButton.disabled = true;

    try {
      const response = await fetch('/api/generate', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ prompt })
      });

      if (!response.ok) {
        if (response.status === 401) {
          showMessage(results, 'Unauthorized — please sign in.');
          return;
        }
        throw new Error(await getApiError(response, `Generation failed (${response.status})`));
      }

      const json = await response.json();
      const heading = document.createElement('h2');
      heading.textContent = 'Result';
      const type = document.createElement('p');
      type.textContent = `Project type: ${json.projectType}`;
      const summary = document.createElement('p');
      summary.textContent = `Summary: ${json.summary}`;
      const blueprint = document.createElement('pre');
      blueprint.textContent = JSON.stringify(json.blueprint, null, 2);
      results.replaceChildren(heading, type, summary, blueprint);
      addGeneratedFiles(results, json.files);

      await saveProject({
        title: json.summary.slice(0, 80),
        prompt,
        projectType: json.projectType,
        files: json.files
      });
    } catch (error) {
      showMessage(results, `Generation failed: ${error.message}`);
    } finally {
      submitButton.disabled = false;
    }
  });

  authForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const email = document.getElementById('email').value;
    const password = document.getElementById('password').value;
    const name = nameInput.value;

    try {
      const response = await fetch(isRegisterMode ? '/api/auth/register' : '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isRegisterMode ? { email, password, name } : { email, password })
      });
      const json = await response.json();
      if (!response.ok) {
        throw new Error(json.error || (isRegisterMode ? 'Registration failed' : 'Sign-in failed'));
      }
      token = json.token;
      localStorage.setItem('xai-token', token);
      accountStatus.textContent = `Signed in as ${json.user.email}`;
      authPanel.style.display = 'none';
      accountPanel.style.display = 'block';
      billingPanel.style.display = 'block';
      await loadProjects();
    } catch (error) {
      setAuthStatus(error.message, true);
    }
  });

  authModeToggle.addEventListener('click', () => setAuthMode(!isRegisterMode));
  document.getElementById('sign-out').addEventListener('click', () => {
    token = '';
    localStorage.removeItem('xai-token');
    accountPanel.style.display = 'none';
    billingPanel.style.display = 'none';
    authPanel.style.display = 'block';
    setAuthMode(false);
    loadProjects();
  });

  checkoutForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const planName = document.getElementById('plan').value;

    try {
      const response = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ planName })
      });

      if (!response.ok) {
        if (response.status === 401) {
          showMessage(results, 'Unauthorized — please sign in.');
          return;
        }
        throw new Error(await getApiError(response, `Checkout failed (${response.status})`));
      }

      const json = await response.json();
      const heading = document.createElement('h2');
      heading.textContent = 'Checkout created';
      const invoice = document.createElement('pre');
      invoice.textContent = JSON.stringify(json.invoice, null, 2);
      results.replaceChildren(heading, invoice);
    } catch (error) {
      showMessage(results, `Checkout failed: ${error.message}`);
    }
  });

  function updateSoundLevel(analyser, samples) {
    analyser.getFloatTimeDomainData(samples);
    const meanSquare = samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length;
    const dbfs = meanSquare > 0 ? 10 * Math.log10(meanSquare) : -Infinity;
    micLevel.textContent = Number.isFinite(dbfs)
      ? `Relative signal level: ${dbfs.toFixed(1)} dBFS`
      : 'Relative signal level: silent';
    audioFrame = window.requestAnimationFrame(() => updateSoundLevel(analyser, samples));
  }

  async function stopMicrophone() {
    if (audioFrame) window.cancelAnimationFrame(audioFrame);
    audioFrame = undefined;
    microphoneStream?.getTracks().forEach(track => track.stop());
    microphoneStream = undefined;
    if (audioContext && audioContext.state !== 'closed') await audioContext.close();
    audioContext = undefined;
    micStartButton.disabled = false;
    micStopButton.disabled = true;
    micStatus.textContent = 'Microphone is off.';
    micLevel.textContent = 'No sound measurement.';
  }

  micStartButton.addEventListener('click', async () => {
    try {
      const AudioContextType = window.AudioContext || window.webkitAudioContext;
      if (!navigator.mediaDevices?.getUserMedia || !AudioContextType) {
        throw new Error('Microphone measurement requires a supported browser and HTTPS or localhost.');
      }
      micStartButton.disabled = true;
      microphoneStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      audioContext = new AudioContextType();
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 1024;
      audioContext.createMediaStreamSource(microphoneStream).connect(analyser);
      micStartButton.disabled = true;
      micStopButton.disabled = false;
      micStatus.textContent = 'Microphone active. Signal is measured in this tab only; sound is not recorded or sent.';
      updateSoundLevel(analyser, new Float32Array(analyser.fftSize));
    } catch (error) {
      await stopMicrophone();
      micStatus.textContent = `Microphone unavailable: ${error.message}`;
    }
  });

  micStopButton.addEventListener('click', () => void stopMicrophone());

  async function stopCamera() {
    cameraStream?.getTracks().forEach(track => track.stop());
    cameraStream = undefined;
    cameraPreview.srcObject = null;
    cameraPreview.hidden = true;
    cameraStartButton.disabled = false;
    cameraStopButton.disabled = true;
    cameraStatus.textContent = 'Camera is off.';
  }

  cameraStartButton.addEventListener('click', async () => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera preview requires a supported browser and HTTPS or localhost.');
      }
      cameraStartButton.disabled = true;
      cameraStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      cameraPreview.srcObject = cameraStream;
      cameraPreview.hidden = false;
      cameraStartButton.disabled = true;
      cameraStopButton.disabled = false;
      cameraStatus.textContent = 'Live preview is local to this tab. Frames are not analyzed, saved, or sent.';
    } catch (error) {
      await stopCamera();
      cameraStatus.textContent = `Camera unavailable: ${error.message}`;
    }
  });

  cameraStopButton.addEventListener('click', () => void stopCamera());

  function updateActivityMetrics() {
    const elapsedSeconds = Math.floor((Date.now() - activityStartedAt) / 1000);
    activityMetrics.textContent = `${activityCount} actions during this local session (${elapsedSeconds}s).`;
  }

  function stopActivityMetrics() {
    document.removeEventListener('pointerdown', recordActivity);
    document.removeEventListener('keydown', recordActivity);
    window.clearInterval(activityTimer);
    activityTimer = undefined;
    activityStartButton.disabled = false;
    activityStopButton.disabled = true;
    if (activityStartedAt) updateActivityMetrics();
  }

  function recordActivity(event) {
    if (!event.isTrusted) return;
    activityCount += 1;
    updateActivityMetrics();
  }

  activityStartButton.addEventListener('click', () => {
    activityCount = 0;
    activityStartedAt = Date.now();
    activityStartButton.disabled = true;
    activityStopButton.disabled = false;
    document.addEventListener('pointerdown', recordActivity);
    document.addEventListener('keydown', recordActivity);
    updateActivityMetrics();
    activityTimer = window.setInterval(updateActivityMetrics, 1000);
  });

  activityStopButton.addEventListener('click', stopActivityMetrics);
  activityResetButton.addEventListener('click', () => {
    activityCount = 0;
    activityStartedAt = activityStartButton.disabled ? Date.now() : 0;
    activityMetrics.textContent = activityStartButton.disabled
      ? '0 actions during this local session (0s).'
      : 'No activity metrics collected.';
  });

  function stopLocalSensing() {
    void stopMicrophone();
    void stopCamera();
    stopActivityMetrics();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopLocalSensing();
  });
  window.addEventListener('beforeunload', stopLocalSensing);

  if (token) {
    authPanel.style.display = 'none';
    accountPanel.style.display = 'block';
    billingPanel.style.display = 'block';
    accountStatus.textContent = 'Signed in. If requests are rejected, sign in again.';
  } else {
    setAuthMode(true);
  }

  checkModelConfiguration();
  loadProjects();
});
