import type { Locator, Page } from "@playwright/test";

import type { MatchDto } from "@/types/match";

import { test as base, expect, suppressDevReloads } from "../test";

const subject = "ALGAN - Álgebra Linear e Geometria Analítica";

const test = base.extend<{ newStudent: () => Promise<Page> }>({
  newStudent: async ({ browser, baseURL }, run) => {
    const secret = process.env.E2E_TEST_SECRET;
    if (!secret) throw new Error("E2E_TEST_SECRET is required");

    const cleanups: (() => Promise<void>)[] = [];
    try {
      await run(async () => {
        const context = await browser.newContext({ baseURL });
        const fixture: { userId?: string } = {};
        const headers = { "x-e2e-secret": secret };
        cleanups.push(async () => {
          try {
            if (fixture.userId) {
              const response = await context.request.delete(
                "/api/auth/test-session",
                {
                  headers,
                  data: { userId: fixture.userId },
                }
              );
              await expect(response).toBeOK();
            }
          } finally {
            await context.close();
          }
        });

        const response = await context.request.post(
          "/api/auth/test-session?role=USER",
          {
            headers,
          }
        );
        await expect(response).toBeOK();
        ({ userId: fixture.userId } = await response.json());
        await suppressDevReloads(context);
        return context.newPage();
      });
    } finally {
      await Promise.all(cleanups.map((cleanup) => cleanup()));
    }
  },
});

async function choose(page: Page, field: Locator, option: string) {
  await field.click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

function next(page: Page) {
  return page.getByRole("button", { name: "Continuar", exact: true });
}

async function openWizard(
  page: Page,
  type: "single" | "bundle",
  currentClass: string
) {
  await page.goto("/swap-requests");
  await expect(next(page)).toBeDisabled();
  const typeButton = page.getByRole("button", {
    name: type === "single" ? /^Permuta individual/ : /^Permuta completa/,
  });
  // The initial HTML arrives before Next.js hydrates the selection controls.
  await expect(async () => {
    await typeButton.click();
    await expect(typeButton).toHaveAttribute("aria-pressed", "true", {
      timeout: 500,
    });
  }).toPass({ timeout: 10_000 });
  await next(page).click();

  await choose(
    page,
    page.getByRole("combobox", { name: "Ano Académico" }),
    "1º Ano"
  );
  if (type === "single") {
    await choose(
      page,
      page.getByRole("combobox", { name: "Disciplina" }),
      subject
    );
  }
  await choose(
    page,
    page.getByRole("combobox", { name: "Turma Atual" }),
    currentClass
  );
  await next(page).click();
  await expect(page.getByText("Ordena as turmas que preferes")).toBeVisible();
}

async function submitRequest(page: Page, type: "single" | "bundle") {
  const responsePromise = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/swap-requests/${type}` &&
      response.request().method() === "POST"
  );
  await page
    .getByRole("button", {
      name: type === "single" ? "Criar pedido" : "Criar pedido completo",
      exact: true,
    })
    .click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  const request = await response.json();
  expect(request.id).toMatch(/^[a-f0-9]{24}$/);
  await expect(page).toHaveURL(
    `/swap-requests?type=${type}&requestId=${request.id}`,
    { timeout: 15_000 }
  );
  return request;
}

async function acceptMatch(page: Page) {
  const responsePromise = page.waitForResponse(
    (response) =>
      /^\/api\/matches\/[^/]+$/.test(new URL(response.url()).pathname) &&
      response.request().method() === "PATCH"
  );
  await page.getByRole("button", { name: "Aceitar Match", exact: true }).click({
    timeout: 20_000,
  });
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual({ action: "accept" });
  const result = (await response.json()) as {
    success: boolean;
    match: MatchDto;
  };
  expect(result.success).toBe(true);
  return result.match;
}

const orderSwitch = "A ordem de preferência importa";
function preferredClassPicker(page: Page) {
  return page.getByRole("combobox");
}

test("a specific-class request progresses through match review and acceptance", async ({
  newStudent,
}) => {
  test.setTimeout(90_000);
  const student = await newStudent();
  const peer = await newStudent();

  await openWizard(student, "single", "1DA");
  await choose(student, preferredClassPicker(student), "1DB");
  const request = await submitRequest(student, "single");
  expect(request).toMatchObject({
    status: "ACTIVE",
    subject: { code: "ALGAN" },
    currentClass: { name: "1DA" },
    preferredClasses: [{ name: "1DB" }],
  });
  await expect(
    student.getByText("A aguardar match", { exact: true })
  ).toBeVisible();

  await openWizard(peer, "single", "1DB");
  await choose(peer, preferredClassPicker(peer), "1DA");
  const reciprocal = await submitRequest(peer, "single");

  await expect(
    student.getByText("Revê o teu match", { exact: true })
  ).toBeVisible({
    timeout: 20_000,
  });
  await expect(student.getByText("1DA", { exact: true })).toHaveCount(2);
  await expect(student.getByText("1DB", { exact: true })).toHaveCount(2);
  await expect(next(student)).toBeDisabled();

  const firstDecision = await acceptMatch(student);
  expect(firstDecision).toMatchObject({
    status: "PROPOSED",
    singleSwapRequestIds: expect.arrayContaining([request.id, reciprocal.id]),
  });
  expect(
    firstDecision.participants.find(({ requestId }) => requestId === request.id)
      ?.status
  ).toBe("accepted");
  await expect(next(student)).toBeDisabled();

  const finalDecision = await acceptMatch(peer);
  expect(finalDecision).toMatchObject({
    id: firstDecision.id,
    status: "ACCEPTED",
    participants: expect.arrayContaining([
      expect.objectContaining({ requestId: request.id, status: "accepted" }),
      expect.objectContaining({ requestId: reciprocal.id, status: "accepted" }),
    ]),
  });
  await expect(next(student)).toBeEnabled({ timeout: 20_000 });
  await next(student).click();
  await expect(student.getByText("Contacto e próximos passos")).toBeVisible();
  await expect(student.getByText("Fala com o teu departamento")).toBeVisible();
});

test("an all-classes request preserves details and preferences when going back", async ({
  newStudent,
}) => {
  const student = await newStudent();
  await openWizard(student, "bundle", "1DC");
  await choose(student, preferredClassPicker(student), "1DD");
  await choose(student, preferredClassPicker(student), "1DE");
  await student.getByRole("switch", { name: orderSwitch }).click();

  await student.getByRole("button", { name: "Voltar", exact: true }).click();
  await expect(
    student.getByRole("combobox", { name: "Ano Académico" })
  ).toHaveText("1º Ano");
  await expect(
    student.getByRole("combobox", { name: "Turma Atual" })
  ).toHaveText("1DC");
  await expect(
    student.getByRole("combobox", { name: "Disciplina" })
  ).toHaveCount(0);
  await next(student).click();
  await expect(
    student.getByRole("switch", { name: orderSwitch })
  ).not.toBeChecked();
  await expect(student.getByText("1DD", { exact: true })).toBeVisible();
  await expect(student.getByText("1DE", { exact: true })).toBeVisible();

  const request = await submitRequest(student, "bundle");
  expect(request).toMatchObject({
    status: "ACTIVE",
    currentClass: { name: "1DC" },
    preferredClasses: [{ name: "1DD" }, { name: "1DE" }],
    preferenceOrderMatters: false,
  });
  await expect(
    student.getByText("A aguardar match", { exact: true })
  ).toBeVisible();
});
