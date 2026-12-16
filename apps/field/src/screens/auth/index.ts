import { setLoginScreen } from "../../shell/slots.js";
import { renderLogin, wireLogin } from "./login.js";

/** Signing in. Not a route: the shell shows it whenever nobody is signed in, whatever the URL. */
setLoginScreen({ render: renderLogin, wire: wireLogin });

export { oidcParams } from "./login.js";
export { completeCompanyCallback, ensureFreshSession, keepsExpiredSession, startSessionKeeper } from "./session-keeper.js";
