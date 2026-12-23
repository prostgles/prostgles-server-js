/** A valid query is blocked by the current permissions. */
export class QueryAccessError extends Error {
  /* Socket.IO serializes denials raised before table dispatch directly. */
  toJSON() {
    return { message: this.message };
  }
}
