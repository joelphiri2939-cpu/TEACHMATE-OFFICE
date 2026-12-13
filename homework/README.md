# TeachMate Office — Homework Receiving Side

## Purpose

The student homework experience lives inside the existing TeachMate Office application. It is not a separate Firebase project or a separate Render service.

## Shared infrastructure

- Teacher application: `TE`
- Office application: `TEACHMATE-OFFICE`
- Shared Render homework service: `https://teachmate-homework.onrender.com`
- Shared Firebase project / Firestore database: `grok-7568a`
- Shared Cloudflare R2 bucket: the bucket already configured on the Render service.

TeachMate and TeachMate Office call the same Render URL. The teacher application uses its teacher routes; Office uses the student routes. Render verifies Firebase ID tokens and school/student permissions. R2 credentials remain only in Render environment variables.

## Current Office integration

- `homework.js` is the student homework controller and owns the learner UI, local drafts, offline state and submission lifecycle.
- `office-integration.js` connects that controller to the existing default Firebase app and the shared Render service. It does not initialize a second Firebase app.
- `index.html` exposes a Student entry point and mounts the student homework feature inside the same Office portal.
- `homework.css` styles the student experience.
- Office loads the teacher app's shared `TE/homework/diagram_editor.js` renderer from the same GitHub Pages origin. For `diagram-package` resources, the student controller retrieves the package and original image through Render, then uses the shared renderer to bake learner-visible annotations, rotation, crop and covers into the displayed image.
- Students create their own homework account after verifying the school's code and their official Student ID. No staff-issued activation code is used.

## Student identity, verification and account creation

The canonical student record remains at:

`schools/{schoolId}/students/{studentRecordId}`

The admin dashboard displays the official Student ID as `student.studentId || studentDocument.id`. These are not necessarily the same value:

- `studentRecordId` is the Firestore document ID used internally to locate the record.
- `officialStudentId` is the exact ID shown in the admin dashboard and entered by the student.

Student verification searches only within the school resolved from the school code. It compares the supplied ID with the record's canonical `studentId` field, falling back to the document ID only when that field is absent. It never creates a student record or generates another Student ID.

### Student onboarding

1. A student enters the school's code and selects **Verify school**.
2. Render looks up the existing school by its `schoolCode` and checks that its status is active/trial/approved and that any expiry date has not passed.
3. The student enters their official Student ID and selects **Verify Student ID**.
4. Render locates the existing student record, checks its status and class assignment, and returns only the minimum confirmation information.
5. The student creates and confirms a password.
6. Render creates the Firebase Authentication account, stores the student-to-auth mapping, and returns a Firebase custom token.
7. The student is signed into the existing Office student homework interface.

**Development limitation:** This temporary onboarding flow treats successful School Code + Student ID verification as sufficient to create the account. That is not adequate identity proof for real student accounts. Add a second identity check and stronger abuse controls before production use.

### Identity and authentication endpoints

- `POST /homework/schools/verify` — verify an existing active school code.
- `POST /homework/students/verify` — verify the official Student ID against an existing student record in that school.
- `POST /homework/student-auth/register` — create the student's Firebase Authentication account after school and Student ID verification.
- `POST /homework/student-auth/login` — verify school code, official Student ID and password, then issue a Firebase custom token.

The credential mapping remains backend-only:

`schools/{schoolId}/studentHomeworkCredentials/{studentRecordId}`

The authenticated profile `users/{uid}` retains the Firestore student record ID in `studentId` and the admin-dashboard ID in `officialStudentId`. Backend authorization uses the record ID for document paths and rechecks that the official ID still matches the student record.


## Student authorization

The backend profile `users/{uid}` contains the trusted student role, school ID, student record ID and class ID.

For each protected student request, Render:
1. Verifies the Firebase ID token.
2. Loads the trusted `users/{uid}` profile.
3. Confirms the student record still exists and is active.
4. Confirms the student's current class still matches the authenticated profile.
5. Confirms the assignment belongs to the same school and class.

Students can read published and closed assignments for their own class. They cannot access another school's assignments or teacher-only answer keys.

Class matching currently compares the assignment's published `className` to the student's `classId` after normalizing underscores and spaces. The teacher-side assigned class value and the student's `classId` must therefore represent the same class identifier. If the app stores a display label instead, the class mapping must be reconciled before student access is opened.

## Render student endpoints

- `POST /homework/student-auth/login` — verify student credentials and issue a Firebase custom token.
- `POST /homework/students/credentials` — headteacher/admin sets or resets a student's password.
- `GET /homework/assignments` — paginated learner-safe assignments for the authenticated student's class.
- `GET /homework/assignments/{assignmentId}` — retrieve one authorized published assignment.
- `POST /homework/resources/sign` — issue short-lived R2 download URLs after authorization.
- `GET /homework/drafts/{assignmentId}` and `PUT /homework/drafts/{assignmentId}` — load and save the student's remote draft.
- `GET /homework/submissions` — list the student's own submission receipts.
- `GET /homework/submissions/{assignmentId}/{submissionId}` — check one submission receipt.
- `POST /homework/submissions` — create an idempotent submission record.

Submission records are separate documents under:

`schools/{schoolId}/students/{studentId}/homeworkSubmissions/{assignmentId}`

Drafts are separate documents under:

`schools/{schoolId}/students/{studentId}/homeworkDrafts/{assignmentId}`

The backend uses Firestore Admin SDK operations for these writes, so student writes do not require broad client-side write permissions. There is one accepted submission per student per assignment; the stable submission ID is stored inside that assignment-keyed record and reused for safe retries.

## Firestore security requirement

The credential mapping and activation collections are backend-only:

`schools/{schoolId}/studentHomeworkCredentials/{studentRecordId}`

`schools/{schoolId}/studentHomeworkActivations/{studentRecordId}`

Firestore Security Rules must deny all client reads and writes to this collection. The Render service uses Firebase Admin SDK and is not restricted by client Firestore rules.

Important: Firestore rules are additive across matching `allow` statements. An explicit deny in one match block does not cancel a broader `allow` elsewhere. Review the complete active rules and ensure no broad rule grants clients access to `studentHomeworkCredentials`.

The specific rule block to include in the active rules is:

```javascript
match /schools/{schoolId}/studentHomeworkCredentials/{studentRecordId} {
  allow read, write: if false;
}
match /schools/{schoolId}/studentHomeworkActivations/{studentRecordId} {
  allow read, write: if false;
}
```

This rule is necessary but not sufficient if another broader matching rule grants access. Review all overlapping matches.

The student client must never read:
`schools/{schoolId}/teachers/{teacherId}/assignmentKeys/{assignmentId}`

## Diagram delivery

Teacher-published diagram resources remain in the shared R2 bucket. Office asks Render for a short-lived signed download URL for each resource. The student viewer loads both:
- The original image resource.
- The corresponding `teachmate.diagram-package` JSON annotation resource.

The Office renderer must reconstruct the annotations over the original image. It must not show only the raw JPEG.

## Submission and reliability

- Each student has independent draft and submission documents.
- A stable submission ID is created before the first request and reused on retries.
- Render checks the assignment revision, current class membership, assignment status and server-side deadline.
- A successful response includes a receipt; the UI must not show "Submitted" before the backend confirms it.
- If the network fails after a possible commit, the client checks the same submission ID before trying again.
- The backend has a per-user request limit and a separate student-login attempt limit. These are safety controls, not proof of a tested concurrency capacity.

## Deployment checklist

1. Confirm the Render service is deployed from `TE/homework/homework-backend` and still uses the existing R2 environment variables.
2. Add `FIREBASE_WEB_API_KEY` to the Render environment.
3. Confirm `ALLOWED_ORIGIN` includes the Office GitHub Pages origin (the same origin used by TeachMate).
4. Deploy the teacher repository changes so the shared Render service has the student routes.
5. Confirm the `/health` endpoint responds.
6. Review active Firestore rules and deny client access to `studentHomeworkCredentials`.
7. Open a headteacher student profile and generate a one-time activation code.
8. Verify the school code and official Student ID in the Student entry point, then activate using the code and create a password.
9. Sign in through the Student entry point using school code, Student ID and password.
10. Verify the student sees only their class assignments.
11. Open a diagram assignment and verify both image and annotations load.
12. Submit a real student attempt and verify the server receipt and Firestore submission record.

## Known boundary

The backend and Office code are committed, but this does not by itself prove that Render has deployed the new routes or that Firestore rules and school class identifiers are correct. Complete the deployment checklist and run a real student sign-in, diagram download and submission before treating the receiving side as production-live.

## Mathematics and past papers (v1.2)

* Equations: maths is written in LaTeX between `$ ... $` (inline) or `$$ ... $$` (display). The shared layer
  `TE/homework/math/tm-math.js` is loaded by both apps (Office loads it from the TE site, like the diagram editor)
  so teachers and students see identical equations. Plain text such as `\frac{d}{dx}[(x^2+3)^2]` is detected and drawn
  as a real equation. The equation button opens an offline editor with templates and a live preview.
* Past papers: the teacher attaches a PDF or photos of the paper, picks it as "the past paper" and lists the
  questions (1(a), 1(b), 3(a)). Students open the original paper in the in-app viewer and answer by typing or by
  photographing handwritten work. Photos are shrunk on the phone, uploaded privately, and verified by the server.
* Safety: maths text is never run as code; KaTeX runs with `trust:false`; length, count and size limits are enforced
  in the page and on the server; students can only fetch their own photos; teachers only for handed-in work.
