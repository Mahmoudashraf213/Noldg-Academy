# Student academic selection

Students select their stage, system, and grade before registering. The API stores the matching existing `StudyTrack` as `users.trackId`; products already belong to a course with its own `trackId`, so no duplicate academic fields are added to products.

Supported stages are `preparatory` and `secondary`. Supported systems remain `general`, `languages`, `al_azhar`, `egyptian_baccalaureate`, and `american_diploma`. Grades use the project's existing relative levels `1`, `2`, and `3` within each stage. Both stages are now allowed for every supported system, including American Diploma.

## Database deployment

Apply the new additive migration to the intended database before deploying the new code:

```sh
npx prisma migrate deploy
npm run db:generate
```

The migration adds a nullable `trackId` foreign key. Existing users, teachers, and administrators remain valid without a track. No student is assigned an arbitrary default. New student registration requires a valid active track; existing students select one through profile updates.

The migration does not create tracks or invent curriculum data. The super admin must create the supported stage/system/grade combinations using the existing `POST /api/academic/tracks` route and connect the appropriate subjects. Only active tracks actually configured in the database appear in registration options.

## Registration screen

Fetch the available choices without an authentication token:

```http
GET /api/auth/registration-options
```

The response has `{ message, success, data }`. `data` contains `stages`, `systems`, `grades`, and `tracks`. Each track includes its `_id`, `name`, `stage`, `system`, and `grade` using the existing API serializer.

The frontend displays stage first, then filters available systems and grades from the returned active tracks. It can also request filtered choices:

```http
GET /api/auth/registration-options?stage=preparatory
GET /api/auth/registration-options?stage=preparatory&system=general
GET /api/auth/registration-options?stage=preparatory&system=general&grade=2
```

Send the selected track's `_id` as `trackId` with the existing registration fields:

```http
POST /api/auth/register
Content-Type: application/json

{
  "name": "Student name",
  "email": "student@example.com",
  "phone": "01012345678",
  "password": "Before123!",
  "trackId": "TRACK_ID_FROM_OPTIONS"
}
```

Missing or malformed `trackId` returns 400. Missing, inactive, or unsupported tracks return 404. Account registration responses keep the existing shape and include the saved `trackId` in account data. Teacher registration and admin creation retain their separate existing contracts.

## Profile and existing students

```http
PUT /api/auth/update
token: STUDENT_ACCESS_TOKEN
Content-Type: application/json

{"trackId":"TRACK_ID_FROM_OPTIONS"}
```

Only students may set this field. They may change to another configured active track. `GET /api/auth/` includes `trackId` and a `track` object with the selected stage, system, and grade. An unconfigured existing student receives 409 when opening the new product catalog, with instructions to select a track.

## Student product catalog

```http
GET /api/products?page=1&limit=20
token: STUDENT_ACCESS_TOKEN
```

Optional query filters: `subjectId` and `type` (`lesson` or `package`). Arbitrary `trackId`, `stage`, `system`, and `grade` query overrides are rejected. The server always uses the student's saved track, matching all three academic dimensions.

The endpoint returns the existing product/pricing representation with `{ message, success, count, data, pagination }`. It lists active products for active tracks and subjects from active approved teachers; single-lesson products require a published lesson. Each product includes its course's track and subject details. Current price and purchase availability are calculated with the existing pricing function.

Existing teacher product management, public pricing, purchases, entitlements, and already purchased content keep their behavior. This feature personalizes the student catalog; it does not introduce a new purchase or access restriction. There is no frontend implementation in this repository; the client must connect its selection controls and product screen to these endpoints.

## Files and verification

Import `Noldg-Student-Tracks.postman_collection.json` into Postman. Set the collection variables `baseUrl`, `stage`, `system`, and `grade`, then run folder **1 - Register and browse** in order. It selects an existing active track, generates a unique demo student, saves the login token, and verifies profile and product track matching. A blank product list is valid when no matching products have been configured. Optional folders cover invalid requests and changing the demo student's track. Running registration creates a real demo account in the database selected by `baseUrl`; the collection does not remove it automatically or contain any live credentials.

The database integration suite was also run successfully against Neon using its temporary isolated schema: 22 tests passed, including student registration and catalog isolation by system, stage, and grade. The test schema was removed by the suite's cleanup. The configured platform schema was not migrated by this test run.

- Modified `prisma/schema.prisma`; created `prisma/migrations/20261108000000_student_study_track/migration.sql` for the user-to-track relationship.
- Modified the auth controller, router, and validator for public registration choices, required student selection, profile changes, and profile display.
- Modified the product controller, router, and validator for the authenticated student catalog.
- Modified `src/modules/academic/academic.controller.js` to allow both stages for all supported systems, as requested.
- Modified `src/utils/constant/messages.js` for the missing-track message.
- Created `tests/student-track.test.js`; extended `tests/security.integration.test.js` with real database catalog isolation checks.
- Created this guide. No dependencies, lock files, authentication headers, or existing purchase rules were changed. The implementation uses existing Prisma relations, Joi validation, middleware, errors, and response patterns.

Verification: Prisma client generation succeeded; unit tests cover required registration choices, invalid tracks, profile role checks, and catalog scoping. Database-backed tests require `TEST_DATABASE_URL`; an unset value skips that suite. The migration has not been applied to the configured live database as part of this change.
