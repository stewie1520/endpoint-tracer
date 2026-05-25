// @ts-check
(function () {
  const vscode = acquireVsCodeApi();
  const input = document.getElementById("endpoint");
  const traceBtn = document.getElementById("trace");
  const statusEl = document.getElementById("status");
  const resultsEl = document.getElementById("results");

  // Restore last query across reloads.
  const prev = vscode.getState();
  if (prev && prev.value) {
    input.value = prev.value;
  }

  function trace() {
    const value = input.value.trim();
    vscode.setState({ value });
    if (!value) {
      return;
    }
    resultsEl.innerHTML = '<div class="hint">Searching…</div>';
    vscode.postMessage({ type: "trace", value });
  }

  traceBtn.addEventListener("click", trace);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
      e.preventDefault();
      trace();
    }
  });

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]),
    );
  }

  function highlightPath(fullPath) {
    return esc(fullPath)
      .split("/")
      .map((seg) => (seg.startsWith(":") ? '<span class="param">' + esc(seg) + "</span>" : esc(seg)))
      .join("/");
  }

  function renderResults(msg) {
    const { matches, query } = msg;
    if (!matches.length) {
      resultsEl.innerHTML =
        '<div class="hint">No controller matched <code>' +
        esc(query.path) +
        "</code>.</div>";
      return;
    }

    const exact = matches.some((m) => m.exact);
    const header = exact
      ? matches.length + " match" + (matches.length > 1 ? "es" : "")
      : "No exact route — " + matches.length + " closest match" + (matches.length > 1 ? "es" : "");
    let html = '<div class="reshead">' + esc(header) + "</div>";

    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const paramKeys = Object.keys(m.params || {});
      const paramHtml = paramKeys.length
        ? '<div class="params">' +
          paramKeys
            .map((k) => '<span class="pchip">' + esc(k) + ": " + esc(m.params[k]) + "</span>")
            .join("") +
          "</div>"
        : "";
      const compose =
        '<div class="compose">' +
        (m.modulePrefix ? '<span class="seg prefix" title="RouterModule prefix">' + esc("/" + m.modulePrefix) + "</span>" : "") +
        '<span class="seg ctrl" title="@Controller">' + esc(normSeg(m.controllerPath)) + "</span>" +
        '<span class="seg method" title="method decorator">' + esc(normSeg(m.methodPath)) + "</span>" +
        "</div>";

      html +=
        '<div class="card" data-i="' + i + '">' +
        '<div class="row1"><span class="verb v-' + esc(m.verb) + '">' + esc(m.verb) + "</span>" +
        '<span class="path">' + highlightPath(m.fullPath) + "</span></div>" +
        '<div class="row2"><span class="cls">' + esc(m.controllerClass) + "." + esc(m.methodName) + "</span></div>" +
        compose +
        paramHtml +
        '<div class="file">' + esc(m.fileLabel) + ":" + esc(m.line) + "</div>" +
        "</div>";
    }
    resultsEl.innerHTML = html;

    resultsEl.querySelectorAll(".card").forEach((card) => {
      card.addEventListener("click", () => {
        const m = matches[Number(card.getAttribute("data-i"))];
        vscode.postMessage({ type: "open", filePath: m.filePath, line: m.line });
      });
    });
  }

  function normSeg(p) {
    if (!p) return "";
    return "/" + p.split("/").filter(Boolean).join("/");
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "results") {
      renderResults(msg);
    } else if (msg.type === "status") {
      statusEl.textContent = msg.ready
        ? msg.count + " routes indexed"
        : "Indexing routes…";
    }
  });

  vscode.postMessage({ type: "ready" });
})();
