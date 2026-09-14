import { DecodeSession, finishDecode, HashMismatchError } from "../core/decode";
import { WrongPassphraseError } from "../core/crypto";

export function renderDecodeView(container: HTMLElement): void {
  container.innerHTML = `
    <div class="panel">
      <div class="field">
        <label for="dec-files">Photo, scan, or PDF</label>
        <input type="file" id="dec-files" accept="image/*,application/pdf" multiple />
        <span class="hint">You can select several files at once - extra pages, or a couple of retry photos of the same page.</span>
      </div>

      <div class="button-row">
        <button class="secondary" id="dec-camera-toggle">Use camera instead</button>
      </div>

      <div id="dec-camera-wrap" hidden>
        <div class="camera-panel">
          <video id="dec-video" autoplay playsinline muted></video>
          <div class="camera-overlay" id="dec-camera-overlay">Point the camera at a page&hellip;</div>
        </div>
        <div class="button-row" style="margin-top:0.6rem;">
          <button class="secondary" id="dec-camera-stop">Stop camera</button>
        </div>
      </div>

      <div class="field">
        <label for="dec-passphrase">Passphrase (only if this document was encrypted)</label>
        <input type="password" id="dec-passphrase" autocomplete="current-password" />
      </div>

      <div class="button-row">
        <button class="primary" id="dec-decode">Decode</button>
        <button class="secondary" id="dec-reset">Start over</button>
      </div>

      <div id="dec-progress"></div>
      <div id="dec-status"></div>
      <div id="dec-result"></div>
    </div>
  `;

  const filesInput = container.querySelector<HTMLInputElement>("#dec-files")!;
  const cameraToggleBtn = container.querySelector<HTMLButtonElement>("#dec-camera-toggle")!;
  const cameraWrap = container.querySelector<HTMLDivElement>("#dec-camera-wrap")!;
  const video = container.querySelector<HTMLVideoElement>("#dec-video")!;
  const cameraOverlay = container.querySelector<HTMLDivElement>("#dec-camera-overlay")!;
  const cameraStopBtn = container.querySelector<HTMLButtonElement>("#dec-camera-stop")!;
  const passphraseInput = container.querySelector<HTMLInputElement>("#dec-passphrase")!;
  const decodeBtn = container.querySelector<HTMLButtonElement>("#dec-decode")!;
  const resetBtn = container.querySelector<HTMLButtonElement>("#dec-reset")!;
  const progressEl = container.querySelector<HTMLDivElement>("#dec-progress")!;
  const statusEl = container.querySelector<HTMLDivElement>("#dec-status")!;
  const resultEl = container.querySelector<HTMLDivElement>("#dec-result")!;

  let session = new DecodeSession();
  let cameraStream: MediaStream | null = null;
  let cameraLoopHandle: ReturnType<typeof setInterval> | null = null;
  const scratchCanvas = document.createElement("canvas");

  function resetAll(): void {
    session = new DecodeSession();
    filesInput.value = "";
    passphraseInput.value = "";
    progressEl.innerHTML = "";
    statusEl.innerHTML = "";
    resultEl.innerHTML = "";
    stopCamera();
  }
  resetBtn.addEventListener("click", resetAll);

  function renderProgress(): void {
    const p = session.progress();
    if (p.status === "empty") {
      progressEl.innerHTML = "";
      return;
    }
    const pct = p.blocksTotal > 0 ? Math.round((p.blocksComplete / p.blocksTotal) * 100) : 0;
    const ready = p.blocksComplete === p.blocksTotal;
    progressEl.innerHTML = `
      <div class="status-box ${ready ? "ok" : ""}">
        ${p.tilesCollected} tile${p.tilesCollected === 1 ? "" : "s"} read &middot; ${p.blocksComplete} of ${p.blocksTotal} block${p.blocksTotal === 1 ? "" : "s"} complete
        <div class="progress-bar"><div style="width:${pct}%"></div></div>
      </div>
    `;
    if (ready) {
      cameraOverlay.textContent = "Enough tiles captured - decoding\u2026";
    } else {
      cameraOverlay.textContent = `${p.tilesCollected} tiles read, ${p.blocksTotal - p.blocksComplete} block(s) still needed`;
    }
  }

  async function feedImageElement(source: CanvasImageSource, width: number, height: number): Promise<number> {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
    const ctx = scratchCanvas.getContext("2d")!;
    ctx.drawImage(source, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    return session.addImage(imageData.data, width, height);
  }

  async function handleFiles(files: FileList): Promise<void> {
    for (const file of Array.from(files)) {
      if (file.type === "application/pdf") {
        const { rasterizePdf } = await import("../core/pdfImport");
        const buf = await file.arrayBuffer();
        const pages = await rasterizePdf(buf);
        for (const p of pages) {
          session.addImage(p.data, p.width, p.height);
        }
      } else {
        const bitmap = await createImageBitmap(file);
        await feedImageElement(bitmap, bitmap.width, bitmap.height);
        bitmap.close();
      }
    }
    renderProgress();
  }

  async function stopCamera(): Promise<void> {
    if (cameraLoopHandle) {
      clearInterval(cameraLoopHandle);
      cameraLoopHandle = null;
    }
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      cameraStream = null;
    }
    cameraWrap.hidden = true;
    cameraToggleBtn.textContent = "Use camera instead";
  }

  async function startCamera(): Promise<void> {
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    } catch {
      statusEl.innerHTML = `<div class="status-box error">Couldn't access the camera. You can still upload a photo or PDF above.</div>`;
      return;
    }
    video.srcObject = cameraStream;
    cameraWrap.hidden = false;
    cameraToggleBtn.textContent = "Hide camera";

    // Continuously sample frames and feed them into the decode session - this is the
    // "pan the phone over the page" flow: no manual capture button needed, tiles
    // accumulate automatically as different parts of the page come into view.
    cameraLoopHandle = setInterval(async () => {
      if (!video.videoWidth || !video.videoHeight) return;
      if (session.isReadyToReconstruct()) return;
      await feedImageElement(video, video.videoWidth, video.videoHeight);
      renderProgress();
      if (session.isReadyToReconstruct()) {
        await stopCamera();
        void runDecode();
      }
    }, 600);
  }

  cameraToggleBtn.addEventListener("click", () => {
    if (cameraStream) {
      void stopCamera();
    } else {
      void startCamera();
    }
  });
  cameraStopBtn.addEventListener("click", () => void stopCamera());

  filesInput.addEventListener("change", () => {
    if (filesInput.files && filesInput.files.length > 0) {
      statusEl.innerHTML = `<div class="status-box">Reading ${filesInput.files.length} file(s)\u2026</div>`;
      handleFiles(filesInput.files)
        .then(() => (statusEl.innerHTML = ""))
        .catch((err) => {
          statusEl.innerHTML = `<div class="status-box error">Couldn't read one of those files: ${escapeHtml(String(err))}</div>`;
        });
    }
  });

  async function runDecode(): Promise<void> {
    resultEl.innerHTML = "";
    if (!session.isReadyToReconstruct()) {
      const p = session.progress();
      if (p.status === "empty") {
        statusEl.innerHTML = `<div class="status-box error">No tiles found yet. Upload a photo, scan, or PDF, or use the camera.</div>`;
      } else {
        statusEl.innerHTML = `<div class="status-box error">Not enough tiles yet: ${p.blocksComplete} of ${p.blocksTotal} blocks complete. Add another photo covering the missing area.</div>`;
      }
      return;
    }

    decodeBtn.disabled = true;
    try {
      const result = await finishDecode(session, passphraseInput.value || null);
      const text = new TextDecoder().decode(result.plaintext);
      statusEl.innerHTML = `<div class="status-box ok">Decoded successfully - checksum verified.</div>`;
      resultEl.innerHTML = `
        <div class="field">
          <label>Recovered text</label>
          <div class="result-text" id="dec-result-text"></div>
        </div>
        <div class="button-row" style="margin-top:0.5rem;">
          <button class="secondary" id="dec-copy">Copy to clipboard</button>
        </div>
      `;
      container.querySelector<HTMLDivElement>("#dec-result-text")!.textContent = text;
      container.querySelector<HTMLButtonElement>("#dec-copy")!.addEventListener("click", () => {
        void navigator.clipboard.writeText(text);
      });
    } catch (err) {
      if (err instanceof WrongPassphraseError) {
        statusEl.innerHTML = `<div class="status-box error">Wrong passphrase (or the data is corrupted beyond recovery). Double-check it and try again.</div>`;
      } else if (err instanceof HashMismatchError) {
        statusEl.innerHTML = `<div class="status-box error">${escapeHtml(err.message)}</div>`;
      } else {
        const message = err instanceof Error ? err.message : String(err);
        statusEl.innerHTML = `<div class="status-box error">Couldn't decode: ${escapeHtml(message)}</div>`;
      }
    } finally {
      decodeBtn.disabled = false;
    }
  }

  decodeBtn.addEventListener("click", () => void runDecode());
}

function escapeHtml(s: string): string {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}
