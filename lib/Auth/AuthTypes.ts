import type { Express, Request, Response } from "express";
import type { AuthenticateOptions } from "passport";
import type {
  Profile as FacebookProfile,
  StrategyOptions as FacebookStrategy,
} from "passport-facebook";
import type { Profile as GitHubProfile, StrategyOptions as GitHubStrategy } from "passport-github2";
import type {
  Profile as GoogleProfile,
  StrategyOptions as GoogleStrategy,
} from "passport-google-oauth20";
import type { MicrosoftStrategyOptions } from "passport-microsoft";
import type OAuth2Strategy from "passport-oauth2";
import type {
  AnyObject,
  AuthInput,
  AuthOutput,
  AuthRequest,
  AuthResponse,
  ClientSchema,
  FieldFilter,
  FullFilter,
  IdentityProvider,
  LocalLoginMode,
  MaybePromise,
  UserLike,
} from "prostgles-types";
import type { DBHandlerServer } from "../DBSchemaBuilder/DBSchemaBuilder";
import type { ClientSocketWithCachedData } from "../DboBuilder/DboBuilderTypes";
import type { DB } from "../Prostgles";
import { getAuthRoute } from "./AuthHandler";
import type { ServerSideRequest } from "./utils/serverSideRequest";

type Awaitable<T> = T | Promise<T>;

export type ExpressReq = Request;
export type ExpressRes = Response;

/**
 * Network details from the HTTP request or socket handshake. Server-side user requests
 * have an empty `ip_address` and no other network details.
 */
export type LoginClientInfo = {
  /** Client IP reported by Express or Socket.IO. */
  ip_address: string;
  /** Address of the peer connected to the server, which may be a proxy. */
  ip_address_remote: string | undefined;
  /** Value of the `X-Real-IP` request header, when present. */
  x_real_ip: string | undefined;
  user_agent: string | undefined;
};

/** Session identity and expiry information used for login and socket caching. */
export type BasicSession = {
  /** Secret session identifier. Use an unpredictable value. */
  sid: string;

  /** Session expiry as a Unix timestamp in milliseconds. */
  expires: number;

  /** How to handle expiry. With the socket auth guard enabled, `"redirect"` requests a reload. */
  onExpiration: "redirect" | "show_error";
};

type SocketClientRequest = { socket: ClientSocketWithCachedData; httpReq?: undefined };
export type HttpClientRequest = {
  httpReq: ExpressReq;
  res: ExpressRes;
  socket?: undefined;
};
/** An incoming Socket.IO connection or an Express request and response. */
export type NetworkClientRequest = SocketClientRequest | HttpClientRequest;
/** Request used to resolve the caller, including server-side requests made with a user ID. */
export type AuthClientRequest = NetworkClientRequest | ServerSideRequest;

/**
 * OAuth providers and their Passport credentials. Each provider can pass `authOpts` to
 * `passport.authenticate` when starting login.
 */
export type ThirdPartyProviders = {
  facebook?: Pick<FacebookStrategy, "clientID" | "clientSecret"> & {
    authOpts?: AuthenticateOptions;
  };
  google?: Pick<GoogleStrategy, "clientID" | "clientSecret"> & {
    authOpts?: AuthenticateOptions;
  };
  github?: Pick<GitHubStrategy, "clientID" | "clientSecret"> & {
    authOpts?: AuthenticateOptions;
  };
  microsoft?: Pick<MicrosoftStrategyOptions, "clientID" | "clientSecret"> & {
    authOpts?: AuthenticateOptions;
  };
  /** Custom OAuth 2.0 strategy with optional display details for the login screen. */
  customOAuth?: OAuth2Strategy.StrategyOptions & {
    authOpts?: AuthenticateOptions;
    displayName?: string;
    displayIconPath?: string;
  };
};

type PasswordRegisterResponse = AuthOutput<"register">;

/** Email registration settings. The application creates the account and handles confirmation. */
export type SignupWithEmail = {
  /** Minimum length of a supplied password, in characters. Defaults to 8. */
  minPasswordLength?: number;

  /** Requires a password at registration. Defaults to `false`. */
  requirePassword?: boolean;

  /** Require an invitation token and hide public signup from clients. */
  requireInvitation?: boolean;

  /**
   * Handles signup after Prostgles checks the required fields and password length.
   * Validate any invitation token here before creating the account.
   */
  onRegister: (data: {
    email: AuthInput<"register">["username"];

    /** Password supplied at registration, or an empty string if omitted. */
    password: string;
    invitationToken: AuthInput<"register">["invitationToken"];
    clientInfo: LoginClientInfo;

    /** Builds an email confirmation URL from the website URL, email address and code. */
    getConfirmationUrl: (data: { code: string; websiteUrl: string }) => string;
    req: ExpressReq;
  }) => Awaitable<PasswordRegisterResponse>;
};

/** Profile and tokens returned by the selected OAuth provider. */
export type AuthProviderUserData =
  | {
      provider: "google";
      profile: GoogleProfile;
      accessToken: string;
      refreshToken: string;
    }
  | {
      provider: "github";
      profile: GitHubProfile;
      accessToken: string;
      refreshToken: string;
    }
  | {
      provider: "facebook";
      profile: FacebookProfile;
      accessToken: string;
      refreshToken: string;
    }
  | {
      provider: "microsoft";
      profile: any;
      accessToken: string;
      refreshToken: string;
    }
  | {
      provider: "customOAuth";
      profile: any;
      accessToken: string;
      refreshToken: string;
    };

/** Local credentials or OAuth profile used to register a user. */
export type RegistrationData =
  | {
      provider: "email";
      profile: {
        username: string;
        password: string;
      };
    }
  | AuthProviderUserData;

/** Configures provider login and the checks performed on the OAuth callback. */
export type LoginWithOAuthConfig<S> = {
  OAuthProviders: ThirdPartyProviders;

  /** Public website URL used to build provider callback URLs. */
  websiteUrl: string;

  /**
   * Checks the callback request before Passport authenticates it. Return a failure to stop login.
   */
  onProviderLoginStart?: (data: {
    provider: IdentityProvider;
    dbo: DBHandlerServer<S>;
    db: DB;
    req: ExpressReq;
    res: ExpressRes;
    clientInfo: LoginClientInfo;
  }) => MaybePromise<
    AuthResponse.OAuthRegisterSuccess | AuthResponse.OAuthRegisterFailure | AuthResponse.AuthFailure
  >;

  /** Handles an error returned by Passport while authenticating the provider callback. */
  onProviderLoginFail?: (data: {
    provider: IdentityProvider;
    error: any;
    dbo: DBHandlerServer<S>;
    db: DB;
    req: ExpressReq;
    res: ExpressRes;
    clientInfo: LoginClientInfo;
  }) => void | MaybePromise<void>;
};

/** User data for a session, split into the server identity and the profile sent to the client. */
export type SessionUser<
  ServerUser extends UserLike = UserLike,
  ClientUser extends UserLike = UserLike,
> = {
  /**
   * Server-side user used by publish rules and callbacks. PostgreSQL receives `id`, `type`
   * and any additional fields selected by `auth.sessionFields`.
   */
  user: ServerUser;

  /** Marks a guest user who can still visit the login page. */
  isAnonymous?: boolean;

  /** Profile sent to the client. Include only fields the client may see. */
  clientUser: ClientUser;

  /** Session metadata for `auth.cacheSession`. Its `sid` must match the request. */
  session?: BasicSession;
};

type AllNeverAndOptional<T> = {
  [P in keyof T]?: never;
};
/**
 * Resolved authentication result with the request's session ID, if present.
 * A session ID alone does not imply that a user was found.
 */
export type AuthResultWithSID<SU = SessionUser> =
  | (SU & { sid: string | undefined; error?: undefined; preferredLogin?: undefined })
  | (AllNeverAndOptional<SU> & {
      sid: string | undefined;
      error?: AuthResponse.AuthFailure;
      preferredLogin?: NonNullable<ClientSchema["auth"]>["preferredLogin"];
    });

/** Result of a session lookup. For a guest, return a preferred login method or `undefined`. */
export type AuthResult<SU = SessionUser> =
  | SU
  | undefined
  | (AllNeverAndOptional<SU> & {
      preferredLogin?: NonNullable<ClientSchema["auth"]>["preferredLogin"];
    });
/** Possible `getUser` results, including a failure or a request to start a new HTTP session. */
export type AuthResultOrError<SU = SessionUser> =
  | AuthResponse.AuthFailure
  | AuthResponse.AuthFailure["code"]
  | AuthResult<SU>
  | {
      type: "new-session";

      /** Session to set as a cookie before redirecting. Available only on HTTP requests. */
      session: BasicSession;
      reqInfo: HttpClientRequest;
    };

/** Database access and a user lookup bound to the current request. */
export type AuthRequestParams<S, SUser extends SessionUser> = {
  db: DB;
  dbo: DBHandlerServer<S>;
  /** Looks up the user for this request. */
  getUser: () => Promise<AuthResultWithSID<SUser>>;
};

/** Resolves users for network and server-side requests and optionally manages login routes. */
export type AuthConfig<S = void, SUser extends SessionUser = SessionUser> = {
  /**
   * Name of the session cookie or socket handshake field. Defaults to `session_id`.
   * Socket.IO reserves `sid`.
   */
  sidKeyName?: string;

  /**
   * Checks incoming sockets and requests handled by the Express auth middleware.
   * Return nothing to continue or an error to reject. Returning a session sets the HTTP
   * cookie and redirects. A socket that receives a session result disconnects.
   */
  onUseOrSocketConnected?: (
    sid: string | undefined,
    client: LoginClientInfo,
    reqInfo: NetworkClientRequest,
  ) => Awaitable<void | { error: string; httpCode: 400 | 401 | 403 } | { session: BasicSession }>;

  /**
   * Resolves an HTTP or socket session for authentication and publish rules. Requests without
   * a session ID receive `undefined` for `sid`. Use `findUser` for server-side user ID lookups.
   */
  getUser: (
    sid: string | undefined,
    dbo: DBHandlerServer<S>,
    db: DB,
    client: LoginClientInfo,
    reqInfo: NetworkClientRequest,
  ) => Awaitable<AuthResultOrError<SUser>>;

  /**
   * Finds a user matching the supplied filter for function access and server-side requests.
   * Apply the entire filter, including any conditions from the function group.
   */
  findUser: (
    userFilter: FullFilter<void, void>,
    dbo: DBHandlerServer<S>,
  ) => Awaitable<SUser["user"] | undefined>;

  /** Extra fields for the PostgreSQL session. `id` and `type` are always included. */
  sessionFields?: FieldFilter<SUser["user"]>;

  /** Installs Express routes for login, logout and any enabled registration methods. */
  loginSignupConfig?: LoginSignupConfig<S, SUser>;

  /**
   * Delay interval for failed login and registration responses in milliseconds. Defaults to 500.
   */
  responseThrottle?: number;

  /**
   * Caches `getUser` results per socket when they include session metadata. Expiry closes the
   * socket. Call `invalidateAuth` when cached permissions change.
   */
  cacheSession?: boolean;
};

/** Outcome of login. Return a session, a success code for a further step, or a failure code. */
export type LoginResponse =
  | {
      session: BasicSession;
      response?: Extract<AuthOutput<"login">, { success: true; code?: undefined }>;
    }
  | {
      session?: undefined;
      response: Extract<AuthOutput<"login">, { success: true; code: string }>;
    }
  | Extract<AuthOutput<"login">, { success: false }>["code"];

/**
 * Magic link ID or email and one-time code to verify. `returnToken` requests the session ID
 * in the response instead of a session cookie.
 */
export type MagicLinkOrOTPData =
  | (Extract<AuthInput<"magicLinkOrOTP">, { id: string }> & {
      type: "magic-link";
      returnToken: boolean;
    })
  | (Extract<AuthInput<"magicLinkOrOTP">, { email: string }> & {
      type: "otp";
      returnToken: boolean;
    });

export const getMagicLinkUrl = ({
  websiteUrl,
  data,
  loginSignupConfig,
}: {
  websiteUrl: string;
  data: MagicLinkOrOTPData;
  loginSignupConfig: AuthConfig["loginSignupConfig"];
}) => {
  if (data.type === "magic-link") {
    return new URL(
      `${getAuthRoute(loginSignupConfig, "magicLinks")}/${encodeURIComponent(data.id)}`,
      websiteUrl,
    ).toString();
  }
  const { code, email } = data;
  const confirmationUrl = new URL(`${websiteUrl}${getAuthRoute(loginSignupConfig, "magicLinks")}`);
  confirmationUrl.searchParams.set("email", email);
  confirmationUrl.searchParams.set("code", code);
  return confirmationUrl.toString();
};
/** Credentials passed to `login`. Use `type` to distinguish a local login from OAuth. */
export type LoginParams =
  | ({
      type: "username";
    } & AuthRequest.LoginData)
  | ({ type: "OAuth" } & AuthProviderUserData);

/** Express routes and application callbacks for signing in, registering and signing out. */
export type LoginSignupConfig<S, SUser extends SessionUser> = {
  /** Express application that serves the auth routes and receives the user middleware. */
  app: Express;

  /** Prefix for auth routes. Defaults to `/auth`. Start with `/` and omit the trailing slash. */
  authRoutesBasePath?: string;

  /**
   * Express session cookie options. Overrides the defaults, including `httpOnly`, `secure`
   * and `sameSite`.
   */
  cookieOptions?: AnyObject;

  /**
   * Disables the route check for socket clients. With `publicRoutes` configured, the guard
   * requests a reload when an unauthenticated client visits a protected path.
   */
  disableSocketAuthGuard?: boolean;

  /**
   * Paths and subpaths accessible without login. The GET handler redirects unauthenticated
   * visitors on protected paths to login with a `returnURL`.
   */
  publicRoutes?: string[];

  /**
   * Serves GET requests that pass the route checks, including public pages.
   * Use `res` to send the response.
   */
  onGetRequestOK?: (
    req: ExpressReq,
    res: ExpressRes,
    params: AuthRequestParams<S, SUser>,
  ) => Awaitable<void>;

  /**
   * Verifies a magic link or one-time code. Enables GET and POST under `/magic-link` within
   * the auth route prefix. Return a session to sign in or a response to send directly.
   */
  onMagicLinkOrOTP?: (
    data: MagicLinkOrOTPData,
    dbo: DBHandlerServer<S>,
    db: DB,
    client: LoginClientInfo,
  ) => Awaitable<
    | {
        session: BasicSession | undefined;
        response?: Extract<AuthOutput<"magicLinkOrOTP">, { success: true }>;
      }
    | {
        session?: undefined;
        response: Extract<AuthOutput<"magicLinkOrOTP">, { success: false }>;
      }
  >;

  /** Enables email registration and configures password and invitation requirements. */
  signupWithEmail?: SignupWithEmail;

  /** Enables login through the configured OAuth providers. */
  loginWithOAuth?: LoginWithOAuthConfig<S>;

  /** Login form shown to the client. Defaults to `"email+password"`. */
  localLoginMode?: LocalLoginMode;

  /**
   * Authenticates local credentials or an OAuth profile. Return a session to sign in,
   * a success code for a further step, or a failure code. To challenge a provider login,
   * set a temporary cookie and redirect with `request.res` before returning the failure code.
   */
  login: (
    params: LoginParams,
    dbo: DBHandlerServer<S>,
    db: DB,
    client: LoginClientInfo,
    getMagicLinkUrl: (data: MagicLinkOrOTPData, websiteUrl: string) => string,
    request: HttpClientRequest,
  ) => Awaitable<LoginResponse>;

  /** Ends the session identified by the cookie when the user signs out. */
  logout: (sid: string | undefined, dbo: DBHandlerServer<S>, db: DB) => Awaitable<void>;
};
