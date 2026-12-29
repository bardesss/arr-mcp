/**
 * CSS and JS as exported strings, served from memory.
 *
 * Not files on disk: the Dockerfile copies `src` and runs `tsc`, and tsc does
 * not emit non-TypeScript files, so a `public/` directory would be silently
 * absent from the image while working perfectly in development. Keeping the
 * assets in modules means the thing that is tested is the thing that ships.
 *
 * There is no build step and no framework, by design. The page is server
 * rendered; this is the small amount of behaviour that genuinely needs a
 * client, polling the log stream, copying the token, and filling the
 * default-user suggestions in after the page has rendered.
 */

/**
 * The light palette, in one place and applied twice.
 *
 * It has to appear under both a media query and an attribute selector, and CSS
 * cannot combine those into one rule. Writing it out twice is how `--ok`,
 * `--warn` and `--bad` came to be missing from the light theme for as long as
 * they were: the status colours were tuned against a near-black panel, and on
 * white the warn amber landed near 1.8:1, illegible on the one row of the log
 * table anyone urgently needs to read. Interpolating a single constant means
 * the next token added cannot be added to only one of them.
 */
const LIGHT = `
  --bg: #f5f6f8; --side: #eceef2; --panel: #fff; --panel-2: #f0f2f5; --line: #d9dee7;
  --text: #1a1d26; --dim: #5b6472; --accent: #1a56db; --primary: #1a56db; --nav-on: #fff;
  --ok: #15803d; --warn: #b45309; --bad: #b91c1c;
  --ok-bg: #dcfce7; --ok-fg: #14532d; --err-bg: #fee2e2; --err-fg: #7f1d1d;
`;

/* --accent is for links and marks, --primary is behind white button text. They
   are one colour in the light theme; in the dark one a blue light enough to
   read as a link on near-black is too light to carry white text (#6ea8fe was
   about 2.2:1), so the button gets a deeper one that clears 4.5:1. */
export const CSS = `
:root {
  --bg: #101216; --side: #0a0c0f; --panel: #171a20; --panel-2: #1d2129; --line: #262b35;
  --text: #e8eaef; --dim: #9ba2ae; --accent: #7aaaff; --primary: #2f6fe0; --nav-on: #1d2129;
  --ok: #3ecf7a; --warn: #f2a531; --bad: #f26b67;
  --ok-bg: #12301e; --ok-fg: #b7f7cd; --err-bg: #3a1618; --err-fg: #ffc9cc;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
/* Follow the OS, unless the config says otherwise. The :not() is what lets an
   explicit dark choice win on a machine set to light. */
@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]) {${LIGHT}}
}
:root[data-theme="light"] {${LIGHT}}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--bg); color: var(--text);
  font: 14px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
}
a { color: var(--accent); }
.logo { width: 24px; height: 24px; flex: none; color: var(--accent); }
.brand {
  display: flex; align-items: center; gap: .6rem; color: var(--text); text-decoration: none;
  font-weight: 700; font-size: 1rem;
}
.brand small { font: 500 .72rem var(--mono); color: var(--dim); }

/* --- the shell -----------------------------------------------------------
   A sidebar beside the page, the way the *arr apps lay themselves out, so the
   menu is where anyone running this stack already looks for it. Wraps rather
   than switching layout at a breakpoint: below about 800px the content's
   flex-basis no longer fits beside the sidebar, and the sidebar becomes a bar
   across the top. */
.app { display: flex; flex-wrap: wrap; min-height: 100vh; }
.side {
  flex: 0 0 220px; box-sizing: border-box; background: var(--side); border-right: 1px solid var(--line);
  display: flex; flex-direction: column; gap: .25rem; padding: 1.1rem .75rem;
  /* Six links and a foot, so the menu never needs the height of a long page:
     it stays in view while the page scrolls past. align-self stops the flex
     item stretching to the content height, which would leave sticky nothing
     to move within, and overflow-y gives the menu a scrollbar of its own on a
     viewport too short to hold it. */
  position: sticky; top: 0; align-self: flex-start; height: 100vh; overflow-y: auto;
}
.side-top { display: flex; align-items: center; justify-content: space-between; gap: .5rem; padding: .2rem .6rem 1.1rem; }
.side-nav { display: flex; flex-direction: column; gap: 2px; }
.side-nav a {
  display: flex; align-items: center; gap: .7rem; padding: .55rem .65rem; border-radius: 6px;
  color: var(--dim); text-decoration: none; font-weight: 500;
}
.side-nav a:hover { background: var(--panel); color: var(--text); }
/* A filled row and a coloured mark. No edge bar. */
.side-nav a.on { background: var(--nav-on); color: var(--text); }
.side-nav a.on .nav-icon { color: var(--accent); }
.nav-icon { width: 18px; height: 18px; flex: none; }
.side-foot {
  margin-top: auto; padding: .9rem .65rem 0; border-top: 1px solid var(--line);
  display: flex; flex-direction: column; gap: .5rem; font-size: .8rem;
}
.side-foot a, button.link { color: var(--dim); }
button.link { background: none; border: 0; padding: 0; font: inherit; text-align: left; cursor: pointer; }
button.link:hover { color: var(--text); filter: none; }
/* Off screen rather than display:none, which would take it out of the tab
   order and leave the menu unreachable from a keyboard. */
.menu-toggle { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; pointer-events: none; }
.burger {
  display: none; width: 44px; height: 44px; box-sizing: border-box; margin: 0;
  align-items: center; justify-content: center; border-radius: 6px; cursor: pointer;
  border: 1px solid var(--line); background: var(--panel-2); color: var(--text);
}
.burger .nav-icon:last-child, .menu-toggle:checked + .burger .nav-icon:first-child { display: none; }
.menu-toggle:checked + .burger .nav-icon:last-child { display: block; }
.menu-toggle:focus-visible + .burger { outline: 2px solid var(--accent); outline-offset: 2px; }
.content { flex: 999 1 560px; min-width: 0; display: flex; flex-direction: column; }
.top { padding: 1rem 1.75rem; border-bottom: 1px solid var(--line); }
.top h1 { margin: 0; font-size: 1.15rem; font-weight: 600; }
main { max-width: 1280px; width: 100%; box-sizing: border-box; padding: 1.5rem 1.75rem 2.5rem; }

/* Sign-in, setup and repair: no session, so no menu. */
header.bare { display: flex; padding: 1rem 1.25rem; border-bottom: 1px solid var(--line); background: var(--side); }
main.bare { margin: 0 auto; }
footer {
  max-width: 1100px; margin: 0 auto; padding: 1rem 1.25rem 2.5rem;
  color: var(--dim); font-size: .85rem;
  display: flex; flex-wrap: wrap; gap: .3rem 1.1rem; align-items: baseline;
}

/* In-page tabs: the log streams. */
.tabs { display: flex; gap: .25rem; flex-wrap: wrap; margin-bottom: .75rem; }
.tabs a {
  padding: .4rem .75rem; border-radius: 6px; text-decoration: none;
  color: var(--dim); font-size: .9rem; font-weight: 500;
}
.tabs a:hover { background: var(--panel); color: var(--text); }
.tabs a.on { background: var(--panel-2); color: var(--text); }

h2 {
  font-size: .78rem; font-weight: 600; text-transform: uppercase; letter-spacing: .06em;
  color: var(--dim); margin: 2rem 0 .75rem;
}
h2:first-child { margin-top: 0; }
/* A config card's own heading. These were h3 directly under the page's h1 with
   no h2 anywhere between, so the outline skipped a level on every tab. Same
   size and weight they already had, one level up. The .login h2 rule comes after
   this on purpose: equal specificity, so it still wins for the sign-in panel. */
.panel h2 {
  font-size: 1.17em; font-weight: 700; text-transform: none; letter-spacing: 0;
  color: var(--text); margin: 0 0 .75rem;
}
/* The create form under a credential table. It had no heading at all, so a bare
   "Name" field sat directly under the last row and read as an edit of it. */
.panel h3 { font-size: 1em; font-weight: 600; color: var(--text); margin: 1.4rem 0 .6rem; }
.login h2 { font-size: 1.1rem; text-transform: none; letter-spacing: 0; color: var(--text); }
p.note { color: var(--dim); font-size: .9rem; margin: .35rem 0 1rem; }
.panel {
  background: var(--panel); border: 1px solid var(--line);
  border-radius: 8px; padding: 1rem 1.1rem; margin-bottom: 1rem;
}
.grid { display: grid; gap: .85rem; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: .9rem 1rem; }
.card h3 { margin: 0 0 .4rem; font-size: .95rem; display: flex; align-items: center; gap: .5rem; }
.card dl { margin: .5rem 0 0; display: grid; grid-template-columns: auto 1fr; gap: .2rem .75rem; font-size: .88rem; }
.card dt { color: var(--dim); }
.card dd { margin: 0; word-break: break-word; }
/* The structured fields under a log message. Dimmer and smaller than the
   message so a scan still reads as one line per event. */
.fields { margin: .25rem 0 0; display: grid; grid-template-columns: auto 1fr; gap: .1rem .6rem; font-size: .8rem; color: var(--dim); }
.fields dt { opacity: .8; }
.fields dd { margin: 0; word-break: break-word; }
.svc-icon { width: 20px; height: 20px; flex: none; color: var(--dim); }
/* Collapsed, a card is one row: mark, id, host, what it may write. Open, it is
   the form it always was. The marker is drawn here because a summary set to
   display:flex loses the browser's own triangle. */
.svc-title { display: flex; align-items: center; gap: .5rem; margin: 0; cursor: pointer; list-style: none; }
.svc-title::-webkit-details-marker { display: none; }
.svc-title::after {
  content: ''; flex: none; width: .45rem; height: .45rem; margin-left: .25rem;
  border-right: 2px solid var(--dim); border-bottom: 2px solid var(--dim);
  transform: rotate(45deg); transition: transform .15s ease;
}
.svc[open] > .svc-title { margin-bottom: .75rem; }
.svc[open] > .svc-title::after { transform: rotate(-135deg); }
@media (prefers-reduced-motion: reduce) { .svc-title::after { transition: none; } }
.svc-host {
  color: var(--dim); font-size: .85em; margin-left: auto;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
}
.svc-writes {
  flex: none; font-size: .75rem; padding: .1rem .45rem; border-radius: 999px;
  border: 1px solid var(--line); background: var(--panel-2); color: var(--dim);
}
/* Status to the right edge, so the dots line up down the grid rather than
   sitting at eight different offsets after eight different service names. */
.card h3 .dot { margin-left: auto; }
.dot { width: .6rem; height: .6rem; border-radius: 50%; display: inline-block; flex: none; }
.dot.ok { background: var(--ok); } .dot.bad { background: var(--bad); } .dot.off { background: var(--dim); }
.remedy {
  margin-top: .6rem; padding: .5rem .65rem; border: 1px solid color-mix(in srgb, var(--warn) 45%, transparent);
  background: color-mix(in srgb, var(--warn) 8%, transparent); border-radius: 6px; font-size: .85rem; color: var(--text);
}
table { width: 100%; border-collapse: collapse; font-size: .87rem; }
/* A health message, a mount path, a URL: one long unbroken value in a cell is
   enough to push the whole page sideways on a phone. overflow-wrap is
   "anywhere" rather than "break-word" because only that value lets the cell's
   min-content width shrink, which is the part that stops the overflow. */
th, td {
  text-align: left; padding: .45rem .6rem; border-bottom: 1px solid var(--line);
  vertical-align: top; overflow-wrap: anywhere;
}
/* The z-index is for .fields dt: its opacity gives it a stacking context, which
   paints it over a sticky header that has no z-index of its own. */
th { color: var(--dim); font-weight: 500; position: sticky; top: 0; z-index: 1; background: var(--panel); }
td.mono, .mono { font-family: var(--mono); font-size: .85em; }
tr.lvl-40 td { color: var(--warn); } tr.lvl-50 td, tr.lvl-60 td { color: var(--bad); }
.scroll { max-height: 65vh; overflow: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }
form.inline { display: flex; gap: .5rem; flex-wrap: wrap; align-items: end; margin-bottom: 1rem; }
label { display: block; font-size: .85rem; color: var(--dim); margin-bottom: .2rem; }
input, select, textarea {
  background: var(--bg); color: var(--text); border: 1px solid var(--line);
  border-radius: 6px; padding: .45rem .6rem; font: inherit; min-width: 0; max-width: 100%;
}
input:focus, select:focus, textarea:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
input[type=checkbox] { min-width: auto; }
/* a.button is the same control as a link: "Create a token" on the dashboard
   went to another page, and an <a> styled as a button is the honest element. */
button, a.button {
  display: inline-flex; align-items: center; justify-content: center; gap: .45rem;
  min-height: 36px; box-sizing: border-box;
  background: var(--primary); color: #fff; border: 1px solid var(--primary); border-radius: 6px;
  padding: .4rem .9rem; font: 500 .9rem/1.2 system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
  cursor: pointer; text-decoration: none;
}
button.ghost, a.button.ghost { background: var(--panel-2); color: var(--text); border-color: var(--line); }
/* Revoke, and Remove. Both were .ghost, which is also what Test is: the two
   controls that cut a client off looked exactly like the one that runs a probe
   and changes nothing. */
button.danger, a.button.danger {
  background: var(--panel-2); color: var(--bad);
  border-color: color-mix(in srgb, var(--bad) 45%, transparent);
}
button:hover, a.button:hover { filter: brightness(1.1); }
button.danger:hover { background: color-mix(in srgb, var(--bad) 14%, transparent); filter: none; }
.row { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; }
/* From tokens, so the colours follow the theme picked in Settings as well as
   the OS's. They used to sit under prefers-color-scheme alone, which put a
   dark message on a light page whenever the two disagreed. */
.msg { padding: .7rem .9rem; border-radius: 6px; margin-bottom: 1rem; font-size: .9rem; }
.msg.ok { background: var(--ok-bg); color: var(--ok-fg); }
.msg.err { background: var(--err-bg); color: var(--err-fg); white-space: pre-wrap; }
.login { max-width: 380px; margin: 12vh auto; }
.login .panel { padding: 1.5rem; }
.field { margin-bottom: .9rem; }
.field input { width: 100%; }
.repair textarea { width: 100%; min-height: 26rem; font-family: var(--mono); font-size: .8rem; }
fieldset { border: 1px solid var(--line); border-radius: 8px; padding: .9rem 1rem; margin: 0 0 1rem; }
legend { padding: 0 .4rem; color: var(--dim); font-size: .85rem; }
.svc-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: .75rem; }
/* What type=password used to do, minus the part that made every password
   manager fill the card as a login form. Chrome, Edge and Safari have had the
   prefixed property for years; Firefox since 116. Where it is unsupported the
   field is a plain text input, which is the honest failure: the server renders
   only one secret into it, the event log's password, which you open that card
   to read, and everything else on screen was just typed. */
.secret { -webkit-text-security: disc; }
[data-icon] { padding: .35rem .5rem; line-height: 0; }
[data-icon]:not(:has(svg)) { line-height: normal; }
[data-reveal][aria-pressed="false"] .eye-slash { display: none; }
dialog {
  background: var(--panel); color: var(--text); border: 1px solid var(--line);
  border-radius: 8px; padding: 0; max-width: 560px; width: calc(100% - 2rem);
}
dialog::backdrop { background: rgba(0, 0, 0, .6); }
dialog .panel { margin: 0; border: 0; border-radius: 8px; max-height: 82vh; overflow: auto; }
.token { display: flex; gap: .5rem; align-items: center; margin-bottom: .5rem; flex-wrap: wrap; }
/* Wraps rather than shrinking: squeezed onto one phone-width line, the field
   holding the token is narrower than the two buttons beside it, and a token
   you cannot see any of is worse than one on its own line. */
.token input { flex: 1 1 14rem; font-family: var(--mono); font-size: .8rem; }
#mcp-config { width: 100%; margin-top: .6rem; font-size: .78rem; white-space: pre; }
.dim { color: var(--dim); }

/* --- the write audit ---------------------------------------------------
   Seven columns, one of them a JSON blob of arguments, was unreadable before
   it was unresponsive: no width makes that table scannable. An entry per
   attempt puts the answer on the first line (what happened, which tool, when)
   and moves the arguments underneath, where their length costs nothing. */
.trail { display: grid; gap: .6rem; }
.entry {
  background: var(--panel); border: 1px solid var(--line);
  border-radius: 8px; padding: .75rem .9rem;
}
.entry-top { display: flex; align-items: baseline; gap: .5rem; flex-wrap: wrap; }
.entry-top .tool { font-weight: 600; }
.entry-top time { margin-left: auto; color: var(--dim); font-size: .8rem; }
.entry dl {
  margin: .55rem 0 0; display: grid; grid-template-columns: auto 1fr;
  gap: .15rem .75rem; font-size: .86rem;
}
.entry dt { color: var(--dim); }
.entry dd { margin: 0; overflow-wrap: anywhere; }
.badge {
  font-size: .72rem; text-transform: uppercase; letter-spacing: .04em;
  padding: .1rem .45rem; border-radius: 999px; white-space: nowrap;
  border: 1px solid var(--line); background: var(--panel-2); color: var(--dim);
}
/* Only the outcomes worth stopping on are coloured. A preview and a dry run
   are the system working, and colouring those too would leave nothing for a
   refusal or a half-finished write to stand out against. */
.badge.applied { color: var(--ok); border-color: currentColor; }
.badge.denied, .badge.attempted { color: var(--warn); border-color: currentColor; }
.badge.failed { color: var(--bad); border-color: currentColor; }

/* --- the dashboard -------------------------------------------------------
   Four numbers, then what needs attention, then one line per service. A
   healthy stack costs a glance; a broken one puts its fix at the top. */
.strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: .75rem; margin-bottom: 1.25rem; }
.stat {
  display: flex; flex-direction: column; gap: .15rem; padding: .85rem 1rem; border-radius: 8px;
  background: var(--panel); border: 1px solid var(--line); color: var(--text); text-decoration: none;
}
.stat:hover { border-color: var(--dim); }
.stat-k { font-size: .78rem; color: var(--dim); font-weight: 500; }
.stat-v { font-size: 1.5rem; font-weight: 600; line-height: 1.3; }
.stat-v small { font-size: .85rem; color: var(--dim); font-weight: 500; }
.stat-s { font-size: .8rem; color: var(--dim); overflow-wrap: anywhere; }
.stat-s.warn { color: var(--warn); }
.dash { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 1.25rem; align-items: start; }
.dash-main, .dash-side { display: flex; flex-direction: column; gap: 1.25rem; min-width: 0; }
.box { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
.box-h { display: flex; align-items: baseline; gap: .75rem; padding: .7rem 1rem; border-bottom: 1px solid var(--line); }
.box-h h2 { margin: 0; flex: 1; }
.box-h a { font-size: .82rem; }
.box-b { padding: .85rem 1rem; }
.box-b > :first-child { margin-top: 0; }
.box-b > :last-child { margin-bottom: 0; }
p.box-b { margin: 0; }
.alert {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: .2rem .85rem; align-items: start;
  padding: .85rem 1rem; border-bottom: 1px solid var(--line);
}
.alert:last-child { border-bottom: 0; }
.sev {
  grid-row: span 2; margin-top: .1rem; font-size: .7rem; font-weight: 700; letter-spacing: .05em; text-transform: uppercase;
  padding: .1rem .45rem; border-radius: 4px; border: 1px solid currentColor; white-space: nowrap;
}
.sev.bad { color: var(--bad); } .sev.warn { color: var(--warn); }
.alert-what { font-weight: 600; overflow-wrap: anywhere; }
.alert-what .mono { font-weight: 400; }
.alert-fix { grid-column: 2; color: var(--dim); font-size: .87rem; }
.alert-act { grid-column: 3; grid-row: 1 / span 2; align-self: center; }
.svc-table th[scope="row"] { color: var(--text); font-weight: 500; position: static; background: none; }
.svc-table tr.group th {
  background: var(--bg); color: var(--dim); font-size: .72rem; font-weight: 600;
  text-transform: uppercase; letter-spacing: .05em; padding: .5rem 1rem .35rem; position: static;
}
.svc-table th:first-child, .svc-table td:first-child { padding-left: 1rem; }
.svc-table th:last-child, .svc-table td:last-child { padding-right: 1rem; white-space: nowrap; }
.svc-table td, .svc-table th { vertical-align: middle; }
.svc-table tbody:last-child tr:last-child > * { border-bottom: 0; }
.svc-table tr.fail { background: color-mix(in srgb, var(--bad) 7%, transparent); }
.svc-name { display: flex; align-items: center; gap: .6rem; }
.tier {
  font-size: .75rem; padding: .05rem .45rem; border-radius: 4px; white-space: nowrap;
  border: 1px solid var(--line); color: var(--dim);
}
.tier.safe { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, transparent); }
.tier.destructive { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 40%, transparent); }
.st { display: inline-flex; align-items: center; gap: .45rem; font-weight: 500; }
.st i { width: .5rem; height: .5rem; border-radius: 50%; background: currentColor; }
.st.ok { color: var(--ok); } .st.bad { color: var(--bad); }
/* A row whose probe has not answered yet. The ring spins rather than filling,
   so a service still being checked never reads as one reporting a colour. */
.st.wait { color: var(--dim); }
.st.wait i {
  width: .6rem; height: .6rem; background: none;
  border: 2px solid currentColor; border-top-color: transparent;
  animation: st-spin .7s linear infinite;
}
@keyframes st-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .st.wait i { animation: none; } }
ul.tokens, ul.feed { list-style: none; margin: .75rem 0; padding: 0; }
.tokens li { display: flex; justify-content: space-between; gap: .75rem; padding: .45rem 0; border-top: 1px solid var(--line); font-size: .87rem; }
.tokens .warn, .warn { color: var(--warn); }
.feed li {
  display: grid; grid-template-columns: auto minmax(0, 1fr); gap: .1rem .6rem; align-items: baseline;
  padding: .55rem 0; border-top: 1px solid var(--line); font-size: .87rem;
}
.feed li:first-child { border-top: 0; padding-top: 0; }
/* Under the tool rather than beside it: a full timestamp and a tool name do
   not share a 320px column. */
.feed time, .feed-sub { grid-column: 2; font-size: .78rem; }
.feed-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dash-side .token { flex-wrap: nowrap; }
.dash-side .token input { flex: 1 1 0; }
.disk { display: flex; flex-direction: column; gap: .35rem; padding: .6rem 0; border-top: 1px solid var(--line); }
.disk:first-child { border-top: 0; padding-top: 0; }
.disk-l { display: flex; justify-content: space-between; gap: .5rem; font-size: .87rem; }
.bar { height: 6px; border-radius: 3px; background: var(--panel-2); overflow: hidden; }
.bar b { display: block; height: 100%; background: var(--accent); border-radius: 3px; }
.bar b.warn { background: var(--warn); }
.small { font-size: .78rem; }
dl.kv { display: grid; grid-template-columns: auto 1fr; gap: .2rem .75rem; margin: 0; font-size: .87rem; }
dl.kv dt { color: var(--dim); } dl.kv dd { margin: 0; }
@media (max-width: 1100px) { .dash { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 700px) {
  .strip { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .6rem; }
  .svc-table .opt { display: none; }
  .alert { grid-template-columns: minmax(0, 1fr); }
  .sev { grid-row: auto; justify-self: start; }
  .alert-fix, .alert-act { grid-column: 1; grid-row: auto; justify-self: start; }
}

/* --- small screens -----------------------------------------------------
   The sidebar becomes a bar across the top with a menu button. Closed, the
   page starts right under it; open, the menu and its links drop down in the
   bar, as the sidebar they are on a wide screen. */
@media (max-width: 800px) {
  .side {
    flex: 1 1 100%; border-right: 0; border-bottom: 1px solid var(--line); padding: .5rem .75rem;
    /* A bar across the top scrolls away with the page: open, the menu is as
       tall as a phone screen, and pinning it would cover the page it links to. */
    position: static; align-self: auto; height: auto; overflow: visible;
  }
  .side-top { padding: 0 0 0 .25rem; }
  .burger { display: inline-flex; }
  .side-nav, .side-foot { display: none; }
  .side:has(.menu-toggle:checked) .side-nav { display: flex; padding: .5rem 0 .25rem; }
  .side:has(.menu-toggle:checked) .side-foot { display: flex; margin-top: .25rem; padding: .75rem .65rem .4rem; }
}
@media (max-width: 700px) {
  .top { padding: .9rem 1rem; }
  main { padding: 1.25rem .9rem 1.5rem; }
  footer { padding: 1rem .9rem 2.5rem; }
  .panel, .card, .entry { padding: .8rem .85rem; }
  /* 16px is the threshold under which iOS Safari zooms the page in on focus,
     and it does not zoom back out, so one tap on a field leaves you scrolled
     sideways across a form you were only trying to type in. */
  input, select, textarea, .token input, #mcp-config { font-size: 16px; }

  /* Tables with too many columns for a phone: the logs, the dashboard's problems,
     library events, and the token and key lists, whose last column is the Revoke
     button. Four columns split about 340px on a phone, so
     the three narrow headings wrap letter by letter, "Le/ve/l", and the
     message keeps what is left. The write audit reached this first and
     answered it by leaving the table for cards; this is that answer applied
     without a second set of markup, because the log table is rendered twice
     (server-side here, client-side in JS) and any card built out of elements
     would have to be built twice too.

     Opt-in by class, not a rule on every table: disks, scans and the IMDb
     status are three short columns each, already readable, worse as cards. */
  .stacked, .stacked tbody, .stacked tr, .stacked td { display: block; }
  .stacked thead { display: none; }
  .stacked tr { padding: .7rem .85rem; border-bottom: 1px solid var(--line); }
  /* A panel already has this padding; the log table's .scroll box does not. */
  .panel .stacked tr { padding-inline: 0; }
  .stacked tr:last-child { border-bottom: 0; }
  .stacked td { border: 0; padding: 0; }
  /* The short cells rejoined into one meta line above the message. Selected by
     position rather than by a class, because "the prose column is the last
     one" is true of both tables and putting it in the markup would hand the
     two renderers another thing to disagree about.

     The :where wrapper keeps this at zero specificity so tr.lvl-40 td still
     colours a warning row. Without it the level cell of a warning renders
     dim, and the level is the one word on that line worth colouring.
     An empty cell, such as a found service with no version, gets no separator. */
  .stacked td:where(:not(:last-child)) { display: inline; font-size: .8rem; color: var(--dim); }
  .stacked td:where(:not(:last-child)) + td:where(:not(:last-child):not(:empty))::before { content: ' · '; }
  .stacked td:where(:last-child) { margin-top: .35rem; }
}

/* The same tables with room to spare. overflow-wrap: anywhere leaves every
   column free to shrink to one letter, and auto layout hands the width out by
   content length, so one long message starves the rest: "inf/o" with half the
   row empty. The short columns keep their words and the message takes what is
   left, and only the message can wrap. */
@media (min-width: 701px) {
  .stacked th:not(:last-child), .stacked td:not(:last-child) { white-space: nowrap; }
  .stacked th:last-child, .stacked td:last-child { width: 100%; }
  /* A release name beside the last column, on the library events table: as long
     as any message, and half the spare width stops either starving the other. */
  .stacked th.prose, .stacked td.prose { white-space: normal; width: 50%; }
  /* The credential tables have no prose column: their last cell is a button.
     The rule above hands the last column every spare pixel, which left the two
     Revoke buttons stranded mid-row with the names crushed against the left.
     The fingerprint takes the slack instead and the buttons line up right. */
  .creds th:last-child, .creds td:last-child { width: 1%; white-space: nowrap; }
  .creds th:nth-child(5), .creds td:nth-child(5) { width: 100%; }
}

/* "still plaintext in config.yaml" was a dim span inside the fingerprint cell.
   On a phone the cell renders inline, so it ran on from the fingerprint and
   read as part of it. Its own line, in the colour of the warning it is. */
.flag { display: block; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; font-size: .78rem; color: var(--warn); }
/* The one-time reveal, nested in the card whose credential it belongs to. */
.reveal { background: var(--panel-2); margin-bottom: 1rem; }
`;

/**
 * Behaviours that genuinely need a client: copying a secret to the clipboard,
 * refreshing the log table without losing scroll position, and reloading a
 * running scan without wiping what you opened or typed. Everything else is a
 * form post and a server render.
 */
export const JS = `
// Say what actually happened. The clipboard write fails on every plain http
// origin, and reporting "Copied" for a fallback that only selected the text is
// how someone pastes the wrong thing and blames the field.
const faces = new WeakMap();
const flash = (btn, text) => {
  // The nodes rather than the text, because an icon button's face is an svg.
  if (!faces.has(btn)) faces.set(btn, [...btn.childNodes]);
  btn.textContent = text;
  setTimeout(() => { btn.replaceChildren(...faces.get(btn)); }, 1600);
};

const selectIn = (el) => {
  el.hidden = false;
  el.removeAttribute('readonly');
  el.select();
  el.setAttribute('readonly', '');
};

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy]');
  if (!btn) return;
  const input = document.getElementById(btn.dataset.copy);
  if (!input) return;
  try {
    await navigator.clipboard.writeText(input.value);
    flash(btn, 'Copied');
  } catch {
    // Clipboard API needs a secure context, and this is deliberately served
    // over http on a LAN, so fall back to selecting the text for the user.
    selectIn(input);
    flash(btn, 'Selected: copy it');
  }
});

// Assembled in the browser, so a token is never rendered into the HTML as
// readable JSON. #bearer exists only in the response that revealed a new token;
// every other render gets the placeholder, because a client config you can only
// copy during one response is a client config you cannot copy.
const PLACEHOLDER = 'PASTE-YOUR-TOKEN';
const secretNow = () => {
  const token = document.getElementById('bearer');
  return token ? token.value : PLACEHOLDER;
};

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy-config]');
  if (!btn) return;
  const box = document.getElementById(btn.dataset.copyConfig);
  const url = document.getElementById('mcp-url');
  if (!box || !url) return;
  const token = { value: secretNow() };

  const config = JSON.stringify({
    mcpServers: {
      'arr-mcp': {
        type: 'http',
        url: url.value,
        headers: { Authorization: 'Bearer ' + token.value }
      }
    }
  }, null, 2);

  try {
    await navigator.clipboard.writeText(config);
    flash(btn, 'Copied');
  } catch {
    // No clipboard on http, and nothing on screen to select, so fill the
    // textarea and reveal it. The token is already on screen in the reveal panel.
    box.value = config;
    selectIn(box);
    flash(btn, 'Selected: copy it');
  }
});

// Assembled here for the same reason as the client config, and with the same
// placeholder when no token is on screen.
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy-url-token]');
  if (!btn) return;
  const url = document.getElementById(btn.dataset.copyUrlToken);
  const box = document.getElementById('mcp-url-token');
  if (!url || !box) return;

  const value = url.value + '?token=' + encodeURIComponent(secretNow());
  try {
    await navigator.clipboard.writeText(value);
    flash(btn, 'Copied');
  } catch {
    box.value = value;
    selectIn(box);
    flash(btn, 'Selected: copy it');
  }
});

// Reveal a secret only on request, so a screenshot or a shoulder does not
// capture every API key on the page by default.
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-reveal]');
  if (!btn) return;
  const input = document.getElementById(btn.dataset.reveal);
  if (!input) return;
  // Masked by the class, not the type: see .secret in the stylesheet.
  const shown = !input.classList.toggle('secret');
  const label = (shown ? 'Hide ' : 'Show ') + btn.dataset.what;
  btn.setAttribute('aria-pressed', String(shown));
  btn.setAttribute('aria-label', label);
  btn.title = label;
});

// The add form: a dialog opened by a button, with fields that follow the
// picker. Both are enhancements: with scripting off, a <noscript> rule styles
// the dialog back into the page and every field shows.
const addService = document.getElementById('add-service');
if (addService) {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-open]');
    if (!btn) return;
    const dialog = document.getElementById(btn.dataset.open);
    if (dialog && !dialog.open) dialog.showModal();
  });

  // A refused add re-renders the page with the dialog open, which to a browser
  // with no script means "inline". Reopen it as the modal it was when posted,
  // so the error at the top and the form it is about are on screen together.
  if (addService.open) {
    addService.close();
    addService.showModal();
  }

  const picker = document.getElementById('add.type');
  if (picker) {
    // Disabled as well as hidden: a hidden field is still posted, and one that
    // fails its pattern stops the form with no message the reader can see.
    const follow = () => {
      for (const el of addService.querySelectorAll('[data-only]')) {
        el.hidden = !el.dataset.only.split(' ').includes(picker.value);
        for (const input of el.querySelectorAll('input')) input.disabled = el.hidden;
      }
    };
    picker.addEventListener('change', follow);
    follow();
  }

  // Test, without leaving the dialog.
  //
  // The unscripted fallback posts this form and gets the page back with the
  // dialog reopened and the fields blank, survivable for a refused Add, which
  // you do once, but not for a test you repeat while fixing a URL. So the
  // scripted path posts the same form to the same route and fills the result in
  // place, which is also what keeps the typed API key off the wire twice and
  // out of the rendered HTML entirely.
  //
  // textContent, never innerHTML: detail and remedy quote whatever the service
  // said back, and this is the one path where that string is put on the page by
  // the browser rather than through the server's escaping template.
  const form = addService.querySelector('form');
  const result = document.getElementById('add-test-result');
  const testBtn = addService.querySelector('button[formaction="/ui/config/test"]');

  if (form && result && testBtn) {
    const say = (kind, text) => {
      const box = document.createElement('div');
      box.className = 'msg ' + kind;
      box.style.margin = '.75rem 0 0';
      box.textContent = text;
      result.replaceChildren(box);
    };

    testBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      testBtn.disabled = true;
      say('ok', 'Testing…');

      try {
        const res = await fetch('/ui/config/test', {
          method: 'POST',
          headers: { accept: 'application/json' },
          body: new FormData(form),
        });
        const d = await res.json();

        if (d.ok) {
          say('ok', 'Reachable in ' + d.latency_ms + ' ms' +
            (d.version ? ', version ' + d.version : '') +
            '. Not added yet: this tested the fields as they are on screen.');
        } else {
          const err = d.error || d;
          say('err', (err.detail || 'Unreachable.') + (err.remedy ? '\\n' + err.remedy : ''));
        }
      } catch {
        say('err', 'Could not reach this server to run the test. Check that the page is still connected.');
      } finally {
        testBtn.disabled = false;
      }
    });
  }
}

// A running scan reloads the page to show progress. The server stamps
// data-reload only on a plain view; this holds off while a dialog or a card is
// open, and for good once a field has been edited, because a reload re-renders
// every form empty. Without scripting, a <noscript> meta refresh does the job.
const reloading = document.querySelector('[data-reload]');
if (reloading) {
  let edited = false;
  document.addEventListener('input', () => { edited = true; });
  document.addEventListener('change', () => { edited = true; });
  const wait = Number(reloading.dataset.reload) * 1000;
  const later = () => {
    if (!edited && !document.querySelector('dialog[open], details[open]')) {
      location.reload();
      return;
    }
    const paused = document.querySelector('[data-paused]');
    if (paused) paused.hidden = false;
    if (!edited) setTimeout(later, wait);
  };
  setTimeout(later, wait);
}

// The log stream polls JSON and builds rows with textContent, never
// innerHTML.
//
// Every other part of this page is server-rendered through an escaping
// template, and that is sound. This one is different in kind: log lines carry
// release names straight from public indexers, which are the most
// attacker-controllable strings in the whole system. Setting
// innerHTML here would make one escaping mistake, anywhere in the server-side
// rendering path, an XSS. Building nodes and assigning textContent makes that
// impossible rather than merely unlikely.
const stream = document.getElementById('log-stream');
if (stream) {
  const follow = document.getElementById('follow');

  const cell = (text, className) => {
    const td = document.createElement('td');
    td.textContent = text == null ? '' : String(text);
    if (className) td.className = className;
    return td;
  };

  const render = (rows) => {
    const table = document.createElement('table');
    // Must match logTable's own class; see the .stacked rules in the CSS.
    table.className = 'stacked';
    const head = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const label of ['Time', 'Level', 'Service', 'Message']) {
      const th = document.createElement('th');
      th.textContent = label;
      hr.appendChild(th);
    }
    head.appendChild(hr);
    table.appendChild(head);

    const body = document.createElement('tbody');
    for (const row of rows) {
      const tr = document.createElement('tr');
      tr.className = 'lvl-' + row.level;
      tr.appendChild(cell(row.time, 'mono'));
      tr.appendChild(cell(row.levelName));
      tr.appendChild(cell(row.service || ''));

      // The server flattened these; this only has to place them, still with
      // textContent: err.message carries whatever the upstream service said.
      const message = cell(row.msg);
      const detail = Array.isArray(row.detail) ? row.detail : [];
      if (detail.length) {
        const dl = document.createElement('dl');
        dl.className = 'fields';
        for (const pair of detail) {
          const dt = document.createElement('dt');
          dt.className = 'mono';
          dt.textContent = pair[0];
          const dd = document.createElement('dd');
          dd.className = 'mono';
          dd.textContent = pair[1];
          dl.appendChild(dt);
          dl.appendChild(dd);
        }
        message.appendChild(dl);
      }
      tr.appendChild(message);
      body.appendChild(tr);
    }
    table.appendChild(body);

    if (rows.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'note';
      empty.textContent = 'Nothing logged yet for this filter.';
      stream.replaceChildren(empty);
      return;
    }
    stream.replaceChildren(table);
  };

  const tick = async () => {
    if (follow && !follow.checked) return;
    try {
      const res = await fetch(stream.dataset.url, { headers: { accept: 'application/json' } });
      if (!res.ok) return;
      const data = await res.json();
      // Scroll position is restored because the container scrolls, not the
      // body; otherwise every poll would jump to the top while reading.
      const top = stream.scrollTop;
      render(Array.isArray(data.rows) ? data.rows : []);
      stream.scrollTop = top;
    } catch { /* a poll that fails is retried on the next tick */ }
  };

  const timer = setInterval(tick, 4000);
  window.addEventListener('beforeunload', () => clearInterval(timer));
}

// Default-user suggestions arrive after the page, as JSON, so the page never
// waits on a service that may be down. Options are nodes with option.value and
// the note is textContent: user names come from the service. A failed fetch
// leaves the field and its pending note exactly as the server rendered them.
if (document.querySelector('[data-users-for]')) {
  (async () => {
    try {
      const res = await fetch('/ui/config/users.json', { headers: { accept: 'application/json' } });
      if (!res.ok) return;
      const data = await res.json();
      const users = data && data.users ? data.users : {};
      for (const input of document.querySelectorAll('[data-users-for]')) {
        const entry = users[input.dataset.usersFor];
        if (!entry) continue;
        if (input.list && Array.isArray(entry.names)) {
          const options = entry.names.map((name) => {
            const o = document.createElement('option');
            o.value = name;
            return o;
          });
          input.list.replaceChildren(...options);
        }
        const note = document.getElementById(input.id + '.note');
        if (note && typeof entry.note === 'string') note.textContent = entry.note;
      }
    } catch { /* the field stays as rendered */ }
  })();
}

// Each dashboard row asks for its own health once the page is up, so a service
// at an address that answers nothing costs that one row its cap instead of
// holding the whole page. Every string shown here was built by healthRowView on
// the server, so this table and the one the server renders cannot come to
// disagree about what a row says, and each is set as text rather than as
// markup: a health check message carries whatever the service put in it.
const healthRows = document.querySelectorAll('[data-health-for]');
if (healthRows.length > 0) {
  (async () => {
    // Under the six connections a browser opens per origin on HTTP/1.1, so the
    // rows cannot starve the page's own stylesheet and script.
    const LANES = 4;

    const el = (tag, cls, text) => {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text) node.textContent = text;
      return node;
    };
    const dropEmpty = host => {
      const note = host && host.querySelector('[data-empty]');
      if (note) note.remove();
    };

    const total = healthRows.length;
    let up = 0;
    let down = 0;
    // A row that got no answer at all. Counted apart from the down ones,
    // because it is not a service reporting a failure, but it is not reachable
    // either: left out of both it would let the tile read "all reachable" over
    // a row that says Unknown.
    let unsure = 0;
    let checks = 0;
    let left = total;

    const counts = () => {
      const value = document.querySelector('[data-stat="services"] .stat-v');
      if (value) value.replaceChildren(document.createTextNode(up + ' '), el('small', '', '/ ' + total + ' up'));
      const sub = document.querySelector('[data-stat="services"] .stat-s');
      const short = down + unsure;
      if (sub) sub.textContent = left > 0 ? left + ' still checking' : short === 0 ? 'all reachable' : short + ' need attention';
      const found = document.querySelector('[data-stat="health"] .stat-v');
      if (found) found.textContent = String(checks);
      const note = document.querySelector('[data-stat="health"] .stat-s');
      if (note && checks > 0) note.textContent = checks === 1 ? '1 reported' : checks + ' reported';
    };

    // No 'ok' means the row never got an answer: no colour, rather than a green
    // or a red the server never said.
    const settle = (row, view) => {
      const pill = row.querySelector('[data-cell="status"] .st');
      if (pill) pill.className = view.ok === undefined ? 'st' : 'st ' + (view.ok ? 'ok' : 'bad');
      const label = row.querySelector('[data-cell="status"] [data-label]');
      if (label) label.textContent = view.status;
      const version = row.querySelector('[data-cell="version"]');
      if (version) version.textContent = view.version || '';
      const latency = row.querySelector('[data-cell="latency"]');
      if (latency) latency.textContent = view.latency || '';
    };

    const addAlert = a => {
      const host = document.querySelector('[data-alerts]');
      if (!host) return;
      dropEmpty(host);
      const box = el('div', 'alert');
      box.appendChild(el('span', 'sev ' + (a.sev || 'bad'), a.label));
      box.appendChild(el('div', 'alert-what', a.what));
      if (a.detail) box.appendChild(el('div', 'alert-fix', a.detail));
      if (a.fix) box.appendChild(el('div', 'alert-fix', a.fix));
      // The one place the page offers to fix an unreachable service, as the
      // server-rendered alert does. A failing health check has no such action:
      // it is the service's own complaint, not an address to correct.
      if (a.act) {
        const edit = el('a', 'button ghost alert-act', 'Edit');
        edit.setAttribute('href', '/ui/config?tab=services');
        box.appendChild(edit);
      }
      host.appendChild(box);
    };

    const diskRow = d => {
      const box = el('div', 'disk');
      const line = el('div', 'disk-l');
      line.appendChild(el('span', '', d.free));
      if (d.total) line.appendChild(el('span', 'dim', d.total));
      box.appendChild(line);
      if (typeof d.pct === 'number') {
        const bar = el('div', 'bar');
        const fill = el('b', d.warn ? 'warn' : '');
        fill.setAttribute('style', 'width:' + d.pct + '%');
        bar.appendChild(fill);
        box.appendChild(bar);
      }
      box.appendChild(el('span', 'dim small', d.services));
      return box;
    };

    // Disk space belongs to the stack, not to a row: the same filesystem is
    // reported by every service that can see it, and folding those together
    // needs all of their answers at once, with a rule that lives on the
    // server. So it is one request after the rows have settled, naming the
    // services that answered so an unreachable one is not waited on twice.
    const stackDisks = async answered => {
      const host = document.querySelector('[data-disks]');
      if (!host || answered.length === 0) return;
      try {
        const res = await fetch('/ui/disks.json?up=' + encodeURIComponent(answered.join(',')), {
          headers: { accept: 'application/json' }
        });
        if (!res.ok) return;
        const rows = (await res.json()).disks || [];
        if (rows.length === 0) return;
        dropEmpty(host);
        host.replaceChildren(...rows.map(diskRow));
      } catch { /* the panel keeps whatever it already said */ }
    };

    const addScan = s => {
      const host = document.querySelector('[data-scans]');
      if (!host) return;
      dropEmpty(host);
      let list = host.querySelector('ul.feed');
      if (!list) {
        list = el('ul', 'feed');
        host.appendChild(list);
      }
      const line = el('li');
      line.appendChild(el('span', 'badge', s.badge));
      line.appendChild(el('span', '', s.service));
      line.appendChild(el('time', 'mono dim', s.time));
      list.appendChild(line);
    };

    const unknown = { status: 'Unknown', version: '', latency: '' };
    const answered = [];
    let stopped = false;

    const one = async row => {
      let view;
      try {
        const res = await fetch('/ui/health.json?instance=' + encodeURIComponent(row.dataset.healthFor), {
          headers: { accept: 'application/json' }
        });
        // The session ended while the rows were being filled. Every row left
        // would answer the same way, so stop asking and reload: the guard on
        // /ui sends them to the sign-in page. Leaving the rows spinning would
        // never say why they had stopped, and there is no typed state here to
        // lose.
        if (res.status === 401) {
          stopped = true;
          location.reload();
          return;
        }
        if (res.ok) view = (await res.json()).view;
      } catch { /* an unreachable arr-mcp leaves the row unknown, like a 404 */ }

      left -= 1;
      if (!view) {
        unsure += 1;
        settle(row, unknown);
        counts();
        return;
      }

      settle(row, view);
      if (view.ok) {
        up += 1;
        // The row's own id, not the one echoed back: this row is what was
        // asked for, whatever the answer calls itself.
        answered.push(row.dataset.healthFor);
      } else down += 1;
      if (view.alert) addAlert({ sev: 'bad', label: view.alert.label, what: view.alert.what, detail: view.alert.detail, fix: view.alert.fix, act: true });
      for (const f of view.failures || []) {
        checks += 1;
        addAlert({ sev: f.sev, label: f.label, what: f.what, detail: f.source, fix: f.message });
      }
      for (const s of view.scans || []) addScan(s);
      counts();
    };

    const queue = Array.prototype.slice.call(healthRows);
    const lane = async () => {
      while (queue.length > 0 && !stopped) await one(queue.shift());
    };
    await Promise.all(Array.from({ length: Math.min(LANES, queue.length) }, lane));
    if (!stopped) await stackDisks(answered);
  })();
}
`;
