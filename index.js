const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");

initializeApp();
setGlobalOptions({ region: "asia-south1", maxInstances: 10 });
const db = getFirestore();
const auth = getAuth();

const PERMISSIONS = new Set([
  "students", "admissions", "content", "payments", "exams",
  "certificates", "support", "staff", "logs"
]);

function requirePermission(request, permission) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in first.");
  const claims = request.auth.token || {};
  if (claims.admin !== true) throw new HttpsError("permission-denied", "Admin access is required.");
  if (claims.role === "superadmin") return;
  const granted = Array.isArray(claims.permissions) ? claims.permissions : [];
  if (!granted.includes(permission)) throw new HttpsError("permission-denied", `Missing permission: ${permission}`);
}
function cleanText(value, max = 180) {
  return String(value ?? "").trim().slice(0, max);
}
function makeStudentId(sequence) {
  const year = new Date().getFullYear();
  return `ALIF-${year}-${String(sequence).padStart(4, "0")}`;
}

exports.decideApplication = onCall(async (request) => {
  requirePermission(request, "admissions");
  const applicationId = cleanText(request.data?.applicationId, 100);
  const decision = cleanText(request.data?.decision, 20);
  if (!applicationId || !["approve", "reject"].includes(decision)) {
    throw new HttpsError("invalid-argument", "A valid application ID and decision are required.");
  }
  const applicationRef = db.collection("applications").doc(applicationId);
  const counterRef = db.collection("system").doc("studentCounter");
  let studentId = null;
  await db.runTransaction(async (tx) => {
    const appSnap = await tx.get(applicationRef);
    if (!appSnap.exists) throw new HttpsError("not-found", "Application not found.");
    const application = appSnap.data();
    if (application.status !== "pending") throw new HttpsError("failed-precondition", "This application has already been reviewed.");
    if (decision === "reject") {
      tx.update(applicationRef, { status: "rejected", reviewedBy: request.auth.uid, reviewedAt: FieldValue.serverTimestamp() });
      return;
    }
    const uid = cleanText(application.uid, 128);
    if (!uid) throw new HttpsError("failed-precondition", "Application has no linked student account.");
    const profileRef = db.collection("users").doc(uid);
    const counterSnap = await tx.get(counterRef);
    const next = Number(counterSnap.exists ? counterSnap.data().value : 0) + 1;
    studentId = makeStudentId(next);
    tx.set(counterRef, { value: next, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    tx.set(profileRef, {
      uid,
      name: cleanText(application.studentName || application.name, 120),
      phone: cleanText(application.phone, 30),
      role: "student",
      studentId,
      admissionStatus: "approved",
      primaryCourseId: cleanText(application.courseId, 120),
      primaryCourseName: cleanText(application.courseName, 160),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    tx.update(applicationRef, { status: "approved", studentId, reviewedBy: request.auth.uid, reviewedAt: FieldValue.serverTimestamp() });
  });
  return { success: true, studentId, message: decision === "approve" ? `Application approved${studentId ? `; Student ID: ${studentId}` : ""}.` : "Application rejected." };
});

exports.reviewPayment = onCall(async (request) => {
  requirePermission(request, "payments");
  const paymentId = cleanText(request.data?.paymentId, 120);
  const decision = cleanText(request.data?.decision, 20);
  if (!paymentId || !["verified", "rejected"].includes(decision)) throw new HttpsError("invalid-argument", "Invalid payment review request.");
  const paymentRef = db.collection("payments").doc(paymentId);
  let invoiceId = null;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(paymentRef);
    if (!snap.exists) throw new HttpsError("not-found", "Payment not found.");
    const payment = snap.data();
    if (payment.status !== "pending") throw new HttpsError("failed-precondition", "Payment has already been reviewed.");
    let feeData = null;
    let feeRef = null;
    if (decision === "verified" && payment.feeId) {
      feeRef = db.collection("fees").doc(cleanText(payment.feeId, 128));
      const feeSnap = await tx.get(feeRef);
      if (!feeSnap.exists) throw new HttpsError("not-found", "Linked fee record not found.");
      feeData = feeSnap.data();
      if (feeData.uid !== payment.uid) throw new HttpsError("permission-denied", "This fee record belongs to another student.");
      const due = Number(feeData.dueAmount ?? feeData.payableAmount ?? 0);
      if (Number(payment.amount || 0) <= 0 || Number(payment.amount || 0) > due) throw new HttpsError("failed-precondition", "Payment amount exceeds the remaining due amount.");
      const paidAmount = Number(feeData.paidAmount || 0) + Number(payment.amount || 0);
      const dueAmount = Math.max(0, Number(feeData.payableAmount || 0) - paidAmount);
      tx.update(feeRef, { paidAmount, dueAmount, status: dueAmount === 0 ? "paid" : "partial", updatedAt: FieldValue.serverTimestamp() });
    }
    tx.update(paymentRef, { status: decision === "verified" ? "paid" : "rejected", reviewedBy: request.auth.uid, reviewedAt: FieldValue.serverTimestamp() });
    if (decision === "verified") {
      const invoiceRef = db.collection("invoices").doc();
      invoiceId = invoiceRef.id;
      const invoiceNo = `ALIF-INV-${new Date().getFullYear()}-${invoiceRef.id.slice(0, 6).toUpperCase()}`;
      tx.set(invoiceRef, {
        uid: payment.uid,
        paymentId,
        invoiceNo,
        amount: Number(payment.amount || 0),
        method: cleanText(payment.method, 40),
        transactionId: cleanText(payment.transactionId, 120),
        status: "paid",
        createdAt: FieldValue.serverTimestamp()
      });
    }
  });
  return { success: true, invoiceId, message: decision === "verified" ? "Payment verified and invoice generated." : "Payment rejected." };
});

exports.issueCertificate = onCall(async (request) => {
  requirePermission(request, "certificates");
  const uid = cleanText(request.data?.uid, 128);
  const courseName = cleanText(request.data?.courseName, 160);
  const type = cleanText(request.data?.type, 40);
  if (!uid || !courseName || !["course-completion", "merit"].includes(type)) throw new HttpsError("invalid-argument", "Student UID, course and certificate type are required.");
  const profileSnap = await db.collection("users").doc(uid).get();
  if (!profileSnap.exists) throw new HttpsError("not-found", "Student profile not found.");
  const suffix = Math.random().toString(36).slice(2, 10).toUpperCase();
  const certId = `ALIF-CERT-${new Date().getFullYear()}-${suffix}`;
  const certRef = db.collection("certificates").doc(certId);
  const studentName = cleanText(request.data?.studentName || profileSnap.data().name, 120);
  const issuedAt = FieldValue.serverTimestamp();
  const maskedName = studentName.length > 2 ? `${studentName.slice(0, 2)}•••` : studentName;
  const publicRef = db.collection("publicCertificateVerifications").doc(certId);
  await db.runTransaction(async (tx) => {
    tx.create(certRef, { uid, studentName, courseName, type, certificateCode: certId, status: "valid", issuedAt, issuedBy: request.auth.uid });
    tx.create(publicRef, { certificateId: certId, studentNameMasked: maskedName, courseName, status: "valid", issuedAt });
    tx.set(db.collection("users").doc(uid), { studentStatus: "certified", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  });
  return { success: true, certificateId: certId, certificateCode: certId, message: `Certificate issued: ${certId}` };
});

exports.revokeCertificate = onCall(async (request) => {
  requirePermission(request, "certificates");
  const certificateId = cleanText(request.data?.certificateId, 128);
  const reason = cleanText(request.data?.reason, 300);
  if (!certificateId || !reason) throw new HttpsError("invalid-argument", "Certificate ID and reason are required.");
  const ref = db.collection("certificates").doc(certificateId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Certificate not found.");
  await db.runTransaction(async (tx) => {
    tx.update(ref, { status: "revoked", revokeReason: reason, revokedBy: request.auth.uid, revokedAt: FieldValue.serverTimestamp() });
    const publicRef = db.collection("publicCertificateVerifications").doc(certificateId);
    tx.set(publicRef, { status: "revoked", revokedAt: FieldValue.serverTimestamp() }, { merge: true });
  });
  return { success: true };
});

exports.verifyApplication = onCall(async (request) => {
  const applicationId = cleanText(request.data?.applicationId, 120);
  if (!applicationId || !/^ALIF-APP-\d{4}-[A-F0-9-]{10,40}$/i.test(applicationId)) {
    throw new HttpsError("invalid-argument", "A valid application ID is required.");
  }
  const snap = await db.collection("applications").doc(applicationId).get();
  if (!snap.exists) return { found: false, message: "Application not found." };
  const data = snap.data();
  const fullName = cleanText(data.studentName || data.name, 120);
  const maskedName = fullName.length > 2 ? `${fullName.slice(0, 2)}•••` : fullName;
  return { found: true, applicationId, studentName: maskedName, courseName: cleanText(data.courseName, 160), status: cleanText(data.status, 24), submittedAt: data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : null };
});

exports.startExam = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in first.");
  const examId = cleanText(request.data?.examId, 128);
  if (!examId) throw new HttpsError("invalid-argument", "Exam ID is required.");
  const examRef = db.collection("exams").doc(examId);
  const examSnap = await examRef.get();
  if (!examSnap.exists || examSnap.data().status !== "published") throw new HttpsError("not-found", "Published exam not found.");
  const exam = examSnap.data();
  const attemptId = `${request.auth.uid}_${examId}`;
  const attemptRef = db.collection("examAttempts").doc(attemptId);
  let response;
  let expired = false;
  await db.runTransaction(async (tx) => {
    const attemptSnap = await tx.get(attemptRef);
    if (attemptSnap.exists) {
      const attempt = attemptSnap.data();
      if (attempt.status !== "in_progress") throw new HttpsError("already-exists", "You have already submitted this exam.");
      const elapsed = Math.floor((Date.now() - attempt.startedAt.toMillis()) / 1000);
      const remainingSeconds = Number(exam.durationMinutes || 30) * 60 - elapsed;
      if (remainingSeconds <= -30) {
        tx.update(attemptRef, { status: "expired", updatedAt: FieldValue.serverTimestamp() });
        expired = true;
        return;
      }
      response = { attemptId, remainingSeconds: Math.max(1, remainingSeconds), resumed: true };
      return;
    }
    const startedAt = FieldValue.serverTimestamp();
    tx.create(attemptRef, { uid: request.auth.uid, examId, status: "in_progress", startedAt, createdAt: startedAt });
    response = { attemptId, remainingSeconds: Number(exam.durationMinutes || 30) * 60, resumed: false };
  });
  if (expired) throw new HttpsError("deadline-exceeded", "Your exam time has expired.");
  return response;
});

exports.submitExam = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in first.");
  const examId = cleanText(request.data?.examId, 128);
  const attemptId = cleanText(request.data?.attemptId, 200);
  const answers = request.data?.answers;
  if (!examId || !attemptId || !answers || typeof answers !== "object" || Array.isArray(answers)) throw new HttpsError("invalid-argument", "Exam ID, attempt ID and answers are required.");
  if (attemptId !== `${request.auth.uid}_${examId}`) throw new HttpsError("permission-denied", "Invalid exam attempt.");
  const examRef = db.collection("exams").doc(examId);
  const paperRef = db.collection("examPapers").doc(examId);
  const keyRef = db.collection("examKeys").doc(examId);
  const attemptRef = db.collection("examAttempts").doc(attemptId);
  const [examSnap, paperSnap, keySnap, attemptSnap] = await Promise.all([examRef.get(), paperRef.get(), keyRef.get(), attemptRef.get()]);
  if (!examSnap.exists || !paperSnap.exists || !keySnap.exists || !attemptSnap.exists) throw new HttpsError("not-found", "Exam attempt is not available.");
  const exam = examSnap.data();
  const attempt = attemptSnap.data();
  if (exam.status !== "published" || attempt.uid !== request.auth.uid || attempt.status !== "in_progress") throw new HttpsError("failed-precondition", "This exam attempt is not active.");
  const elapsed = Math.floor((Date.now() - attempt.startedAt.toMillis()) / 1000);
  if (elapsed > Number(exam.durationMinutes || 30) * 60 + 30) {
    await attemptRef.update({ status: "expired", updatedAt: FieldValue.serverTimestamp() });
    throw new HttpsError("deadline-exceeded", "Your exam time has expired.");
  }
  const questions = Array.isArray(paperSnap.data().questions) ? paperSnap.data().questions : [];
  const keyMap = keySnap.data().answers || {};
  if (!questions.length) throw new HttpsError("failed-precondition", "Exam has no questions.");
  let score = 0;
  let totalMarks = 0;
  for (const question of questions) {
    const key = keyMap[question.id];
    const marks = Number(key?.marks || question.marks || 1);
    totalMarks += marks;
    if (key && Number(answers[question.id]) === Number(key.answer)) score += marks;
  }
  const resultRef = db.collection("results").doc();
  await db.runTransaction(async (tx) => {
    const current = await tx.get(attemptRef);
    if (!current.exists || current.data().status !== "in_progress") throw new HttpsError("already-exists", "Exam has already been submitted.");
    tx.create(resultRef, { uid: request.auth.uid, examId, examTitle: cleanText(exam.title, 160), score, totalMarks, status: "pending_review", submittedAt: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp() });
    tx.update(attemptRef, { status: "submitted", resultId: resultRef.id, submittedAt: FieldValue.serverTimestamp() });
  });
  return { success: true, resultId: resultRef.id, score, totalMarks };
});

exports.setStaffAccess = onCall(async (request) => {
  if (!request.auth || request.auth.token?.admin !== true || request.auth.token?.role !== "superadmin") {
    throw new HttpsError("permission-denied", "Only the Super Admin can manage staff access.");
  }
  const uid = cleanText(request.data?.uid, 128);
  const requested = Array.isArray(request.data?.permissions) ? request.data.permissions.map(p => cleanText(p, 40)).filter(p => PERMISSIONS.has(p)) : [];
  if (!uid) throw new HttpsError("invalid-argument", "Staff UID is required.");
  await auth.getUser(uid);
  await auth.setCustomUserClaims(uid, { admin: true, role: "staff", permissions: [...new Set(requested)] });
  await db.collection("users").doc(uid).set({ role: "staff", permissions: [...new Set(requested)], updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return { success: true, message: "Staff access updated. Ask the staff member to sign in again." };
});
