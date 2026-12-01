// Run from the functions directory. Keep credentials off GitHub and out of the public project.
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

const projectId = process.env.FIREBASE_PROJECT_ID;
const email = process.argv[2];
if (!projectId || !email) {
  console.error("Usage: FIREBASE_PROJECT_ID=your-project-id GOOGLE_APPLICATION_CREDENTIALS=/local/path/service-account.json node set-admin.mjs admin@example.com");
  process.exit(1);
}
initializeApp({ credential: applicationDefault(), projectId });
const auth = getAuth();
const db = getFirestore();
const user = await auth.getUserByEmail(email);
await auth.setCustomUserClaims(user.uid, { admin: true, role: "superadmin", permissions: [] });
await db.collection("users").doc(user.uid).set({ uid: user.uid, email: user.email, role: "admin", adminRole: "superadmin", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
console.log(`Super Admin enabled for ${email}. Sign out and sign in again to refresh the token.`);
