import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  previewBrowserSignIn, readSessionState, rememberTeamSignIn, takeBrowserSignInFromLocation, takePairingCodeFromLocation, takeInvitedEmailFromLocation,
} from "./lib/session";
import { bootstrapBrand, productName } from "./lib/brand";
import { t } from "./lib/i18n";
import { loadPageLanguage } from "./lib/language-preference";
import { applySkinChoice, readSkinChoice } from "./lib/skins";
import { applyChatWidth, readChatWidth } from "./lib/chat-width";
import { applyChatTextSize, readChatTextSize } from "./lib/chat-text-size";
import { applyFont, readFont } from "./lib/fonts";
import { applySoftwareRendering } from "./lib/software-rendering";
import { loadTheme, startTheme } from "./lib/theme/runtime";
import { settleInterfaceMode } from "./lib/new-look";
import { BrowserSignInPage } from "./pair/BrowserSignInPage";
import { PairPage, TeamLeftPage } from "./pair/PairPage";
import { TEAM_LEFT_REFUSAL } from "../shared/cloud-hints";
import { HomeScreen, SignedOutAtHome } from "./components/HomeScreen";
import { PageBoundary } from "./components/PageBoundary";
import { endedBeforeReload, forgetEndedSession } from "./lib/session-ended";
import { signInGateShown } from "./lib/sign-in-gate";
import { startDesktopLaunchMarks } from "./lib/launch-marks";
import { serverFetch } from "./lib/relay-server";
import { webOrigin } from "../shared/app-frame/csp";
import { startFirstSnapshot } from "./state/first-snapshot";
import { startStaleChunkGuard } from "./lib/stale-chunk";
import "./styles.css";

// Before first paint; settleInterfaceMode must run before applySkin writes omb-skin.
settleInterfaceMode();
applySkinChoice(readSkinChoice());
applyFont(readFont());
applySoftwareRendering();
applyChatWidth(readChatWidth());
applyChatTextSize(readChatTextSize());
startTheme();
const pageLanguage = loadPageLanguage();

// The app is its own chunk, so these pages don't parse it. Everywhere else its fetch starts now, alongside the session
// read, instead of after it. A failed fetch renders as a throw, so PageBoundary offers a reload.
const PAGES_WITHOUT_THE_APP = new Set(["/home", "/pair", "/desktop-viewer", "/local-app", "/local-app/embed"]);
// A chunk the server no longer serves (a redeploy mid-session) reloads the tab instead of leaving it on the error page.
startStaleChunkGuard();
const loadApp = () => import("./App").catch((error: unknown) => ({ default: (): never => { throw error; } }));
const loadTradeShell = () => import("./modules/personal/TradeShell").catch((error: unknown) => ({ TradeShell: (): never => { throw error; } }));
// 旧版分享链接使用根路径，先保留原参数交给智能体会话接续。
if (location.pathname === "/" && new URLSearchParams(location.search).has("thread")) {
  history.replaceState(history.state, "", "/agents" + location.search + location.hash);
}
// 旧版 /quant 与 #quant 直链先归一到 /trade，直接进入轻量交易壳而无需预先加载聊天模块。
const legacyQuantMatch = /^#quant(?:\/([^?]*))?(?:\?(.*))?$/.exec(location.hash);
const legacyQuantPath = /^\/quant(?:\/([^/?]*))?\/?$/.exec(location.pathname);
if (legacyQuantMatch || legacyQuantPath) {
  const page = legacyQuantMatch?.[1] ?? legacyQuantPath?.[1] ?? "trader";
  const query = new URLSearchParams(legacyQuantMatch?.[2] ?? (legacyQuantPath ? location.search : ""));
  const aliases: Record<string, string> = {
    settings: "settings", risk: "settings", exchanges: "settings", macro: "macro",
    collection: "collection", diagnostics: "settings", strategy: "lab", signals: "signals", factors: "lab", attribution: "lab",
  };
  let target = aliases[page] ?? "home";
  if (page === "risk" || page === "exchanges") query.set("section", page);
  if (page === "diagnostics") query.set("section", "runtime");
  if (target === "lab") query.set("kind", page === "strategy" ? "studies" : page === "attribution" ? "outcomes" : "values");
  if (query.get("section") === "records") target = "records";
  history.replaceState(history.state, "", "/trade#" + target + (query.size ? "?" + query.toString() : ""));
}
const directTrade = /^\/trade\/?$/.test(location.pathname);
const withTheApp = !PAGES_WITHOUT_THE_APP.has(location.pathname) && !directTrade;
// Asked before the app's scripts, so it isn't queued behind them on a browser's few connections per server.
if (withTheApp) startFirstSnapshot();
const appPage = withTheApp ? loadApp() : null;
const tradePage = directTrade ? loadTradeShell() : null;
if (appPage) startDesktopLaunchMarks();

/** A team's name as its server describes itself to anyone (the descriptor's label), null when it can't say. */
const teamName = () => serverFetch("/.well-known/openmausbot/environment").then((res) => res.json() as Promise<{ label?: unknown; capabilities?: { cloudTeam?: unknown } }>)
  .then((descriptor) => (descriptor.capabilities?.cloudTeam === true && typeof descriptor.label === "string" ? descriptor.label : null), () => null);

async function chooseRoot(): Promise<React.ReactNode> {
  const home = window.ogb?.home;
  await pageLanguage;
  if (location.pathname === "/home" && home) return <HomeScreen bridge={home} manage={window.ogb?.cloudPlan?.manage} />;
  if (location.pathname === "/pair") {
    const signIn = takeBrowserSignInFromLocation();
    if (signIn) {
      const preview = await previewBrowserSignIn(signIn);
      return preview ? <BrowserSignInPage credential={signIn} owner={preview.owner} team={preview.team} /> : <PairPage initialCode={null} reason={t("pair.browser.signInFailed")} />;
    }
    return <PairPage initialCode={takePairingCodeFromLocation()} initialEmail={takeInvitedEmailFromLocation()} />;
  }
  const session = await readSessionState();
  if (location.pathname === "/local-app/embed") {
    const origin = webOrigin(new URLSearchParams(location.search).get("parentOrigin"));
    if (!origin || window.parent === window) return <p role="alert">Local app host unavailable.</p>;
    if (session.kind !== "session" || !session.scopes.includes("client")) {
      window.parent.postMessage({ protocol: "xbrain.native.v1", status: "sign-in" }, origin);
      return <p role="status">Sign in to OpenMausBot in its own window.</p>;
    }
  }
  if (session.kind === "unauthenticated") {
    if (session.errorKey === "serverError.auth.teamLeft" || session.error === TEAM_LEFT_REFUSAL) {
      signInGateShown("team_left");
      return <TeamLeftPage team={await teamName()} />;
    }
    const ended = endedBeforeReload();
    signInGateShown(ended ? "session_ended" : "signed_out");
    const pair = (
      <PairPage
        initialCode={null}
        reason={ended ? t("pair.sessionEnded") : session.error}
        reasonKey={ended ? undefined : session.errorKey}
      />
    );
    return home ? <SignedOutAtHome bridge={home} fallback={pair} /> : pair;
  }
  forgetEndedSession();
  if (session.kind === "session") rememberTeamSignIn(session.teamSignIn);
  if (session.kind === "loopback" && session.trust === "service") {
    signInGateShown("service_trust");
    return <PairPage initialCode={null} reason={t("pair.serviceTrust")} />;
  }
  if (location.pathname === "/desktop-viewer") {
    const { DesktopViewer } = await import("./components/DesktopViewer");
    return <DesktopViewer />;
  }
  if (location.pathname === "/local-app" || location.pathname === "/local-app/embed") {
    const { LocalAppWindow } = await import("./local-app-window");
    const query = new URLSearchParams(location.search);
    const rev = query.get("rev");
    return <LocalAppWindow id={query.get("id") ?? ""} revision={rev && /^\d{1,6}$/.test(rev) ? Number(rev) : undefined}
      embedOrigin={location.pathname.endsWith("/embed") ? webOrigin(query.get("parentOrigin")) ?? undefined : undefined} />;
  }
  if (directTrade) {
    const { TradeShell } = await (tradePage ?? loadTradeShell());
    void loadTheme();
    return <TradeShell />;
  }
  const { default: App } = await (appPage ?? loadApp());
  void loadTheme();
  return <App />;
}

// The window is named before the brand file is asked for: the answer only ever renames it.
document.title = productName();
void Promise.all([bootstrapBrand(), chooseRoot(), pageLanguage]).then(([, root]) => {
  createRoot(document.getElementById("root")!).render(<StrictMode><PageBoundary>{root}</PageBoundary></StrictMode>);
});
