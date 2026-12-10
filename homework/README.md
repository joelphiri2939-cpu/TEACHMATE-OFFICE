# TeachMate Office — Homework Receiving Side

## Purpose

Build the learner-facing homework experience inside TeachMate Office. This folder owns the receiving, reading, answering, and submitting experience. It must not duplicate the teacher authoring/publishing system.

## Integration principles

1. Read assignments from the existing school assignment records published by the TeachMate teacher app:
   `schools/{schoolId}/assignments/{assignmentId}`.
2. Treat the published assignment as the source of truth. Do not create a second assignment schema in TeachMate Office.
3. Keep answer keys and teacher-only data out of every learner-facing read path. The receiving client must never request or expose the teacher answer-key documents.
4. For diagram questions, load the original image and its matching diagram package, then render the annotations over the image. Showing only the JPEG is incorrect.
5. Keep learner answers and submission records separate from published assignment content.
6. Respect assignment availability, due dates, class membership, and submission state using server/database-authoritative data and security rules. Client-side filtering is not authorization.
7. Design for mobile-first use and unreliable connectivity, but do not claim an answer is submitted until the server confirms it.

## Existing repository facts

- The Office portal currently routes authenticated head teachers to `headteacher.html` and school admins to `admin.html`.
- Both dashboards initialize Firebase in their own module scripts.
- The head teacher dashboard uses `schoolId` and stores school learners at `schools/{schoolId}/students/{studentId}`.
- The teacher app publishes learner-safe assignment documents at `schools/{schoolId}/assignments/{assignmentId}` and stores teacher-only answer keys separately under `schools/{schoolId}/teachers/{teacherId}/assignmentKeys/{assignmentId}`.
- The Office portal currently describes itself as a portal for head teachers and school admins; a learner sign-in and learner identity flow has not yet been established in this folder.

## Proposed component boundaries

These are proposed responsibilities, not implemented files yet. Confirm the learner access/authentication model and the existing Firestore rules before wiring data access.

| File | Responsibility |
| --- | --- |
| `homework.js` | Feature entry point; mounts the homework experience and coordinates the child components. |
| `homework-data.js` | Fetches learner-visible assignments and submission state; validates the published record shape. |
| `homework-identity.js` | Resolves the signed-in learner, school, and class membership. Must follow the approved learner authentication model. |
| `homework-list.js` | Displays available, in-progress, submitted, and past-due assignments. |
| `homework-viewer.js` | Displays assignment instructions and renders supported question types. |
| `diagram-renderer.js` | Reconstructs a diagram from its original image plus the stored annotation package. |
| `homework-response.js` | Manages answers while the learner works, including validation and navigation between questions. |
| `homework-submit.js` | Submits answers safely and handles confirmed, pending, and failed submission states. |
| `homework.css` | Scoped styles for the homework experience. |

## Data flow

1. Authenticate the learner using the agreed learner access model.
2. Resolve the learner's school and class membership.
3. Query only assignments that the learner is authorized to read.
4. Load assignment resources, including diagram image/package pairs, when needed.
5. Render questions and collect responses locally.
6. Submit responses to the agreed submission path.
7. Confirm the server write and show the resulting submission status.

## Decisions required before implementation

- How learners sign in: individual Firebase accounts, school-issued learner credentials, or another existing mechanism.
- How a learner identity maps to `schools/{schoolId}/students/{studentId}` and class membership.
- Whether students use this Office portal's existing URL or a separate learner route/app shell.
- The exact Firestore rules and submission document path. Do not assume teacher-app publishing rules already permit learner reads or submissions.
- The exact assignment resource URL/reference fields and diagram-package association in the published record. Reuse the teacher app's actual contract; do not guess field names.

## Build order

1. Confirm learner access, identity, and database permissions.
2. Implement and verify the data/identity boundary.
3. Build the assignment list.
4. Build the question viewer and diagram renderer.
5. Build answer capture and submission.
6. Add offline recovery and polish after the online submission lifecycle is correct.

No learner-facing code is implemented by this planning document.
