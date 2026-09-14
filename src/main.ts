import "./style.css";
import { renderEncodeView } from "./ui/encodeView";
import { renderDecodeView } from "./ui/decodeView";

const app = document.querySelector<HTMLDivElement>("#app")!;

app.innerHTML = `
  <header class="masthead">
    <h1>Paper Backup</h1>
    <p>Turn text into printable, camera-readable pages - erasure-coded so a torn corner or a lost page doesn't cost you the document, with optional passphrase encryption.</p>
  </header>
  <div class="ruler" aria-hidden="true"></div>
  <div class="tabs" role="tablist">
    <button class="tab-button" id="tab-encode" role="tab" aria-selected="true" aria-controls="panel-encode">Encode</button>
    <button class="tab-button" id="tab-decode" role="tab" aria-selected="false" aria-controls="panel-decode">Decode</button>
  </div>
  <div id="panel-encode" role="tabpanel" aria-labelledby="tab-encode"></div>
  <div id="panel-decode" role="tabpanel" aria-labelledby="tab-decode" hidden></div>
  <footer class="app-footer">
    Runs entirely in your browser - nothing you type or scan is sent anywhere. See the README for the file format spec and known limitations.
  </footer>
`;

const tabEncode = document.querySelector<HTMLButtonElement>("#tab-encode")!;
const tabDecode = document.querySelector<HTMLButtonElement>("#tab-decode")!;
const panelEncode = document.querySelector<HTMLDivElement>("#panel-encode")!;
const panelDecode = document.querySelector<HTMLDivElement>("#panel-decode")!;

function showTab(which: "encode" | "decode") {
  const encodeActive = which === "encode";
  tabEncode.setAttribute("aria-selected", String(encodeActive));
  tabDecode.setAttribute("aria-selected", String(!encodeActive));
  panelEncode.hidden = !encodeActive;
  panelDecode.hidden = encodeActive;
}

tabEncode.addEventListener("click", () => showTab("encode"));
tabDecode.addEventListener("click", () => showTab("decode"));

renderEncodeView(panelEncode);
renderDecodeView(panelDecode);
