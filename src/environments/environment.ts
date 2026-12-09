export const environment = {
  production: false,
  /** Base URL of the Spring Boot API. Empty = same origin (use proxy.conf.json in dev). */
  apiUrl: '',
  /**
   * Google OAuth 2.0 Client ID (Web application) for Google Identity Services.
   * MUST be identical to the backend's GOOGLE_CLIENT_ID (audience check).
   * Authorized JavaScript origin: http://localhost:4200
   */
  googleClientId: '35519343587-et0k4cinp5nvfl71rbdao11j2g8saag7.apps.googleusercontent.com',
};
