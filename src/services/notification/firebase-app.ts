import { type App, cert, getApps, initializeApp } from 'firebase-admin/app';
import { firebaseCredentials } from '../../config/env.config';

/** Our own named app, so a library that initialises the default Firebase app cannot clash with it. */
const FIREBASE_APP_NAME = 'tencoinx-push';

/** The one Firebase app of this process, made on first use; null when the service account is not configured. */
export function firebaseApp(): App | null {
  const credentials = firebaseCredentials();
  if (!credentials) return null;
  return (
    getApps().find((existing) => existing.name === FIREBASE_APP_NAME) ??
    initializeApp(
      { credential: cert(credentials), projectId: credentials.projectId },
      FIREBASE_APP_NAME,
    )
  );
}
