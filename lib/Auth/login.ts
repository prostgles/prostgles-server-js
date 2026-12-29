import type { AuthHandler } from "./AuthHandler";
import { getClientRequestIPsInfo, HTTP_FAIL_CODES } from "./AuthHandler";
import type { ExpressReq, LoginParams } from "./AuthTypes";
import { getMagicLinkUrl, type BasicSession } from "./AuthTypes";
import type { LoginResponseHandler } from "./endpoints/setLoginRequestHandler";
import { throttledAuthCall } from "./utils/throttledReject";
import { getAuthResponse } from "./utils/getAuthResponse";

export async function login(
  this: AuthHandler,
  req: ExpressReq,
  res: LoginResponseHandler,
  loginParams: LoginParams,
) {
  const config = this.config;
  if (!config) {
    throw new Error(
      "AuthHandler config is missing. Make sure to initialize AuthHandler with Prostgles instance that has auth config.",
    );
  }
  const start = Date.now();
  const { responseThrottle = 500 } = config;

  const errCodeOrSession = await throttledAuthCall(async () => {
    const { login } = config.loginSignupConfig ?? {};
    if (!login) {
      console.error("Auth login config missing");
      return "server-error";
    }

    const { db, dbo } = this.dbHandles;
    const result = await login(
      loginParams,
      dbo,
      db,
      getClientRequestIPsInfo({ httpReq: req }),
      (data, websiteUrl) =>
        getMagicLinkUrl({
          loginSignupConfig: config.loginSignupConfig,
          websiteUrl,
          data,
        }),
      { httpReq: req, res },
    );

    if (typeof result === "string" || !result.session) {
      return result;
    }

    const sessionErrorCode = getBasicSessionErrorCode(result.session);
    if (sessionErrorCode) {
      return sessionErrorCode;
    }

    return result;
  }, responseThrottle);

  const loginResponse =
    typeof errCodeOrSession === "string" ?
      {
        session: undefined,
        response: { success: false, code: errCodeOrSession } as const,
      }
    : errCodeOrSession;

  await this.prostgles.opts.onLog?.({
    type: "auth",
    command: "login",
    success: !!loginResponse.session,
    duration: Date.now() - start,
    sid: loginResponse.session?.sid,
    socketId: undefined,
  });

  if (res.headersSent) {
    return;
  }
  if (!loginResponse.session) {
    const response = getAuthResponse("login", loginResponse.response);
    if (!response.success) {
      const errorCode = response.code;
      const statusCode =
        errorCode === "server-error" ? HTTP_FAIL_CODES.INTERNAL_SERVER_ERROR
        : errorCode === "password-missing" ? HTTP_FAIL_CODES.UNAUTHORIZED
        : errorCode === "totp-token-missing" ? HTTP_FAIL_CODES.UNAUTHORIZED
        : HTTP_FAIL_CODES.BAD_REQUEST;
      return res.status(statusCode).json(response);
    }
    return res.json(response);
  }
  this.setCookieAndGoToReturnURLIfSet(loginResponse.session, {
    req,
    res,
    /* Reloading an OAuth callback would redeem its single-use code again. */
    redirectToOriginalUrl: loginParams.type === "username",
  });
}

export const getBasicSessionErrorCode = (session: Pick<BasicSession, "expires" | "sid">) => {
  const { sid, expires } = session;
  if (!sid) {
    console.error("Invalid sid");
    return "server-error";
  }
  if (sid && (typeof sid !== "string" || typeof expires !== "number")) {
    console.error(
      "Bad login result type. \nExpecting: undefined | null | { sid: string; expires: number }",
    );
    return "server-error";
  }
  if (expires < Date.now()) {
    console.error(
      "auth.login() is returning an expired session. Can only login with a session.expires greater than Date.now()",
    );
    return "server-error";
  }
};
