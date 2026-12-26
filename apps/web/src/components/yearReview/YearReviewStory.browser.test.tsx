import "../../index.css";

import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { YearReviewFrame, YearReviewContent } from "./YearReviewStory";
import { YEAR_REVIEW_FIXTURE } from "./yearReviewFixture";
import { yearReviewSlides } from "./yearReviewStory.logic";

it("walks the story to a share card that keeps project names out until asked", async () => {
  await using _screen = await render(
    <YearReviewFrame year={2026}>
      <YearReviewContent year={YEAR_REVIEW_FIXTURE} />
    </YearReviewFrame>,
  );
  await expect.element(page.getByRole("heading", { name: "Your 2026 in p0code" })).toBeVisible();

  const slides = yearReviewSlides(YEAR_REVIEW_FIXTURE);
  await userEvent.click(page.getByRole("button", { name: "Start" }));
  await userEvent.keyboard("{ArrowRight}");
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByText("prompts sent", { exact: true })).toBeVisible();
  for (let slide = 1; slide < slides.indexOf("projects"); slide += 1) {
    await userEvent.click(page.getByRole("button", { name: "Next" }));
  }
  await expect.element(page.getByText("Project A")).toBeVisible();
  expect(page.getByText("secret-garden").query()).toBeNull();

  for (let slide = slides.indexOf("projects"); slide < slides.length - 1; slide += 1) {
    await userEvent.click(page.getByRole("button", { name: "Next" }));
  }
  const card = page.getByRole("img", { name: /Night Owl/ });
  await expect.element(card).toBeVisible();
  expect(card.element().textContent).not.toContain("secret-garden");

  await userEvent.click(page.getByRole("switch"));
  await vi.waitFor(() => expect(card.element().textContent).toContain("secret-garden"));
});
