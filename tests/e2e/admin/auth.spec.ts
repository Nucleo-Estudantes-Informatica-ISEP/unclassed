import { expect, test } from "../test";

test("authenticated admin can open the matching dashboard and access cron data", async ({
  page,
}) => {
  await page.goto("/dashboard");
  await expect(
    page.getByRole("heading", { name: "Advanced Matching Dashboard" })
  ).toBeVisible();
  await page.getByRole("tab", { name: "Cron Monitor" }).click();
  await expect(page.getByRole("tab", { name: "Cron Monitor" })).toHaveAttribute(
    "aria-selected",
    "true"
  );

  const res = await page.request.get("/api/admin/cron");
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({
    success: true,
    scheduler: { isStarted: false },
  });
});
