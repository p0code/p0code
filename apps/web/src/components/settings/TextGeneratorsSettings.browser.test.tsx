import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { TextGeneratorsSettings } from "./TextGeneratorsSettings";

it("moves between generator services with arrows and tabs from Custom to its URL", async () => {
  await using screen = await render(
    <TextGeneratorsSettings
      environmentId={EnvironmentId.make("local")}
      environmentLabel="Local"
      providers={[]}
      readOnly={false}
    />,
  );
  await screen.getByRole("button", { name: "Add generator" }).click();
  const services = screen.getByRole("radiogroup", { name: "Service" });
  const first = services.getByRole("radio", { name: "OpenAI" });
  await first.click();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(services.getByRole("radio", { name: "OpenRouter" })).toBeChecked();
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
  const custom = services.getByRole("radio", { name: "Custom" });
  await expect.element(custom).toBeChecked();
  await expect.element(custom).toHaveFocus();
  await userEvent.tab();
  await expect.element(screen.getByRole("textbox", { name: "Base URL" })).toHaveFocus();
  await userEvent.tab({ shift: true });
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(first).toBeChecked();
  await expect.element(first).toHaveFocus();
});
