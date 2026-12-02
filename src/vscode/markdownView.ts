import * as vscode from "vscode";

/**
 * Markdown rendering for the chat webviews, shared by ChatPanel and AgentPanel.
 * Replies are rendered in the webview with `marked` (its browser build, loaded
 * from the extension's own node_modules), re-rendered as text streams in.
 *
 * Safety: the panels' CSP only runs scripts carrying the page nonce, so
 * rendered HTML can't execute anything (inline handlers and javascript: URLs
 * included) and can't load remote images. On top of that, raw HTML in the
 * model's output is shown as text, and links are kept only for http(s)/mailto.
 */

function markedDir(extensionUri: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(extensionUri, "node_modules", "marked", "lib");
}

/** Webview options the panel needs so it may load marked. */
export function markdownResourceRoots(extensionUri: vscode.Uri): vscode.Uri[] {
  return [markedDir(extensionUri)];
}

/** The <script> tag that loads marked. Must come before the page's own script. */
export function markdownScriptTag(webview: vscode.Webview, extensionUri: vscode.Uri, nonce: string): string {
  const src = webview.asWebviewUri(vscode.Uri.joinPath(markedDir(extensionUri), "marked.umd.js"));
  return `<script nonce="${nonce}" src="${src}"></script>`;
}

/** Styles for rendered replies; put inside the page's <style>. Elements to render into get class "md". */
export const MARKDOWN_CSS = /* css */ `
  .md { white-space: normal; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); line-height: 1.5; word-wrap: break-word; }
  .md > :first-child { margin-top: 0; }
  .md > :last-child { margin-bottom: 0; }
  .md p, .md ul, .md ol, .md pre, .md table, .md blockquote { margin: 0 0 8px; }
  .md h1, .md h2, .md h3, .md h4 { margin: 12px 0 6px; line-height: 1.3; }
  .md h1 { font-size: 1.3em; } .md h2 { font-size: 1.15em; } .md h3, .md h4 { font-size: 1em; }
  .md ul, .md ol { padding-left: 22px; }
  .md li { margin: 2px 0; }
  .md code { font-family: var(--vscode-editor-font-family); font-size: 0.92em; background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  .md .code { position: relative; margin: 0 0 8px; }
  .md pre { background: var(--vscode-textCodeBlock-background); border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 8px 10px; overflow-x: auto; margin: 0; }
  .md pre code { background: none; padding: 0; font-size: var(--vscode-editor-font-size); white-space: pre; }
  .md .copy { position: absolute; top: 4px; right: 4px; font-size: 0.8em; padding: 1px 8px; opacity: 0; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; border-radius: 3px; cursor: pointer; }
  .md .code:hover .copy, .md .copy:focus { opacity: 1; }
  .md table { border-collapse: collapse; display: block; overflow-x: auto; }
  .md th, .md td { border: 1px solid var(--vscode-panel-border); padding: 4px 8px; text-align: left; vertical-align: top; }
  .md th { background: var(--vscode-editor-inactiveSelectionBackground); }
  .md blockquote { border-left: 3px solid var(--vscode-textBlockQuote-border); background: var(--vscode-textBlockQuote-background); margin-left: 0; padding: 4px 10px; }
  .md a { color: var(--vscode-textLink-foreground); }
  .md hr { border: none; border-top: 1px solid var(--vscode-panel-border); margin: 10px 0; }
`;

/**
 * Defines `renderMarkdown(el, text)` in the page: renders `text` into `el`,
 * at most once per animation frame however fast deltas arrive. Falls back to
 * plain text if marked failed to load.
 */
export const MARKDOWN_JS = /* js */ `
  const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
  if (window.marked) {
    window.marked.use({
      gfm: true,
      breaks: true,
      renderer: {
        // Raw HTML from the model is shown as text, never as markup.
        html(token) { return escapeHtml(token.text); },
        link(token) { return /^(https?:|mailto:)/i.test(token.href) ? false : this.parser.parseInline(token.tokens); },
        image(token) { return escapeHtml(token.text || ""); },
      },
    });
  }
  const pendingRender = new Map();
  function renderMarkdown(el, text) {
    el.__raw = text;
    if (pendingRender.has(el)) return;
    pendingRender.set(el, requestAnimationFrame(() => {
      pendingRender.delete(el);
      if (!window.marked) { el.textContent = el.__raw; el.style.whiteSpace = "pre-wrap"; return; }
      el.innerHTML = window.marked.parse(el.__raw);
      for (const pre of el.querySelectorAll("pre")) {
        const wrap = document.createElement("div");
        wrap.className = "code";
        pre.replaceWith(wrap);
        const copy = document.createElement("button");
        copy.className = "copy";
        copy.textContent = "Copy";
        copy.addEventListener("click", () => {
          navigator.clipboard.writeText(pre.innerText).then(() => { copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 1200); });
        });
        wrap.append(pre, copy);
      }
    }));
  }
  function appendMarkdown(el, delta) { renderMarkdown(el, (el.__raw || "") + delta); }
`;

/** One sentence on output format, shared by both chat system prompts. */
export const FORMAT_GUIDANCE =
  "Format replies in GitHub-flavored Markdown: short paragraphs and bullet lists, fenced code blocks with a language tag for code, " +
  "and headings only for long answers. Use a table only for a short comparison of plain values; never put code blocks or multi-line text inside table cells.";
