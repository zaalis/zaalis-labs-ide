// What the server adds to the objects it receives from Node and Express.
declare global {
  interface Error {
    status?: number;
    code?: string | number;
  }
  namespace NodeJS {
    interface Process { pkg?: unknown }
  }
  namespace Express {
    interface Request {
      // The account behind the session; set by session-guard.
      user?: any;
      isTunnel?: boolean;
      isMobile?: boolean;
      isBrowser?: boolean;
      isCodestrale?: boolean;
      messengerContinuation?: boolean;
    }
  }
}
export {};
