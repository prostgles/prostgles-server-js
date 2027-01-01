import type { RequestHandler } from "express";
import type { AuthHandler } from "./AuthHandler";
import { getAuthRoutesBasePath, getClientRequestIPsInfo } from "./AuthHandler";
import { setCatchAllRequestHandler } from "./endpoints/setCatchAllRequestHandler";
import { setLoginRequestHandler } from "./endpoints/setLoginRequestHandler";
import { setLogoutRequestHandler } from "./endpoints/setLogoutRequestHandler";
import { setMagicLinkOrOTPRequestHandler } from "./endpoints/setMagicLinkOrOTPRequestHandler";
import { setOAuthRequestHandlers } from "./endpoints/setOAuthRequestHandlers";
import { setRegisterRequestHandler } from "./endpoints/setRegisterRequestHandler";
import { setupUserContextMiddleware } from "./middleware/userContextMiddleware";
import type { AuthConfig } from "./AuthTypes";

export function setupAuthRoutes(this: AuthHandler, config: AuthConfig) {
  const { loginSignupConfig, onUseOrSocketConnected } = config;

  if (!loginSignupConfig) {
    return;
  }
  const {
    app,
    publicRoutes = [],
    onMagicLinkOrOTP,
    loginWithOAuth,
    signupWithEmail,
  } = loginSignupConfig;
  if (publicRoutes.find((r) => typeof r !== "string" || !r)) {
    throw "Invalid or empty string provided within publicRoutes ";
  }

  const authRoutesBasePath = getAuthRoutesBasePath(loginSignupConfig);
  app.use(authRoutesBasePath, (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  setupUserContextMiddleware.bind(this)(app);

  if (signupWithEmail) {
    setRegisterRequestHandler.bind(this)(signupWithEmail, app);
  }

  if (loginWithOAuth) {
    setOAuthRequestHandlers.bind(this)(app, loginWithOAuth);
  }

  if (onUseOrSocketConnected) {
    const prostglesUseMiddleware: RequestHandler = async (req, res, next) => {
      const reqInfo = { httpReq: req, res };
      const errorInfoOrSession = await onUseOrSocketConnected(
        this.getSIDNoError(reqInfo),
        getClientRequestIPsInfo(reqInfo),
        reqInfo,
      );

      if (errorInfoOrSession && "error" in errorInfoOrSession) {
        const { error, httpCode } = errorInfoOrSession;
        res.status(httpCode).json({ error });
        return;
      }

      if (errorInfoOrSession && "session" in errorInfoOrSession) {
        const { session } = errorInfoOrSession;
        return this.validateSessionAndSetCookie(session, { req, res });
      }
      next();
    };
    app.use(prostglesUseMiddleware);
  }

  if (onMagicLinkOrOTP) {
    setMagicLinkOrOTPRequestHandler.bind(this)(onMagicLinkOrOTP, app);
  }

  setLoginRequestHandler.bind(this)(app);

  /* Redirect if not logged in and requesting non public content */
  setCatchAllRequestHandler.bind(this)(app, config);

  setLogoutRequestHandler.bind(this)(app, config);
}
