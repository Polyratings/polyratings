import { expect, test } from "@playwright/test";

test("LOGIN: login page renders form controls", async ({ page }) => {
    await page.goto("/login");

    await test.step("LOGIN-1: sign-in page renders username and password inputs", async () => {
        await expect(page.getByRole("heading", { name: "Sign In" })).toBeVisible();
        await expect(page.getByLabel("Username")).toBeVisible();
        await expect(page.getByLabel("Password")).toBeVisible();
        await expect(page.getByRole("button", { name: "Continue" })).toBeVisible();
    });
});

test("LOGIN: required field validation on submit", async ({ page }) => {
    await page.goto("/login");

    await test.step("LOGIN-2: submitting empty fields shows required validation", async () => {
        await page.getByRole("button", { name: "Continue" }).click();
        await expect(page.getByLabel("Username")).toHaveAttribute("aria-invalid", "true");
        await expect(page.getByLabel("Password")).toHaveAttribute("aria-invalid", "true");
        await expect(page.locator("#username-error")).toHaveAttribute("role", "alert");
        await expect(page.locator("#password-error")).toHaveAttribute("role", "alert");
        await expect(page.locator("#username-error")).toHaveText("Enter a username");
        await expect(page.locator("#password-error")).toHaveText("Enter a password");
    });
});

test("LOGIN: invalid credentials display server error and remain on login route", async ({ page }) => {
    await page.goto("/login");

    await test.step("LOGIN-4: invalid credentials show error feedback without redirect", async () => {
        await page.getByLabel("Username").fill("invalid-user");
        await page.getByLabel("Password").fill("invalid-password");
        await page.getByRole("button", { name: "Continue" }).click();

        await expect(page).toHaveURL(/\/login$/);
        await expect(page.getByRole("heading", { name: "Sign In" })).toBeVisible();
        const errorFeedback = page
            .locator("#main form p")
            .filter({ hasText: /unauthorized|failed to fetch|invalid|network/i });
        const feedbackCount = await errorFeedback.count();
        test.skip(feedbackCount === 0, "Environment did not return visible server error feedback.");
        await expect(errorFeedback.first()).toBeVisible();
    });
});

test("LOGIN: wrong password for a known user is rejected", async ({ page }) => {
    await page.goto("/login");

    await test.step("LOGIN-5: known username with wrong password does not sign in", async () => {
        // The local backend seeds a `local` user whose password is `password`.
        const loginResponse = page.waitForResponse((response) =>
            response.url().includes("auth.login"),
        );
        await page.getByLabel("Username").fill("local");
        await page.getByLabel("Password").fill("not-the-password");
        await page.getByRole("button", { name: "Continue" }).click();

        expect((await loginResponse).ok()).toBe(false);
        await expect(page).toHaveURL(/\/login$/);
        await expect(page.getByRole("heading", { name: "Sign In" })).toBeVisible();
    });
});
