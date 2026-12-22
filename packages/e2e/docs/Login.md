# Login – Business Requirements

## Feature

The login route presents the admin sign-in form and surfaces validation or server errors when credentials are missing or invalid.

## User Stories

- As an admin, I want to reach a sign-in form so I can authenticate for moderation tools.
- As an admin, I want clear validation and error feedback when credentials are missing or invalid.

## Acceptance Criteria

| ID      | Criterion                                                                         | Priority |
| ------- | --------------------------------------------------------------------------------- | -------- |
| LOGIN-1 | Navigating to `/login` renders the "Sign In" heading and username/password inputs | Must     |
| LOGIN-2 | Submitting empty fields shows validation errors for required fields               | Must     |
| LOGIN-4 | Invalid credentials display server error feedback without redirect                | Must     |
| LOGIN-5 | A known username with the wrong password is rejected and does not reach `/admin`  | Must     |

## Test Scenarios

| Scenario                               | Criteria Covered | Spec            | Status      |
| -------------------------------------- | ---------------- | --------------- | ----------- |
| Login page renders form controls       | LOGIN-1          | `login.spec.ts` | Implemented |
| Required field validation on submit    | LOGIN-2          | `login.spec.ts` | Implemented |
| Invalid credentials show error message | LOGIN-4          | `login.spec.ts` | Implemented |
| Wrong password for a known user        | LOGIN-5          | `login.spec.ts` | Implemented |

## Notes

- LOGIN-4 expects the sign-in failure message, or the too-many-requests message when the environment's login rate limit has been reached. Both mean the attempt was refused.
- LOGIN-5 uses the `local` user that the backend seeds in local development. On environments without that user it still checks that sign-in is refused.

## Implementation

- **Spec file:** `packages/e2e/src/login.spec.ts`
- **Tests:** `LOGIN: login page renders form controls`, `LOGIN: required field validation on submit`, `LOGIN: invalid credentials display server error and remain on login route`, `LOGIN: wrong password for a known user is rejected`
- **Status:** Implemented
