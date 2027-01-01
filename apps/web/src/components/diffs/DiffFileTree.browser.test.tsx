import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DiffFileTree } from "./DiffFileTree";

function findTreeRow(path: string): HTMLElement | null {
  for (const host of document.querySelectorAll("*")) {
    const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
    if (row) return row;
  }
  return null;
}

const tree = (
  <div className="flex h-[400px] w-[300px]">
    <DiffFileTree
      ariaLabel="Files"
      expansionKey="pull-request"
      entries={[
        { path: "src/alpha/one.ts", status: "modified" },
        { path: "src/beta/two.ts", status: "modified" },
      ]}
      onSelectFile={() => {}}
    />
  </div>
);

it("comes back with the folders it left collapsed when remounted under the same key", async () => {
  {
    await using _screen = await render(tree);
    await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).not.toBeNull());
    findTreeRow("src/beta/")!.click();
    await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).toBeNull());
  }

  await using _screen = await render(tree);
  await vi.waitFor(() => expect(findTreeRow("src/alpha/one.ts")).not.toBeNull());
  expect(findTreeRow("src/beta/")).not.toBeNull();
  expect(findTreeRow("src/beta/two.ts")).toBeNull();
});

it("keeps a collapsed parent folder from a later page collapsed after a remount and when it gains a folder", async () => {
  const firstPage = [
    { path: "early/one.ts", status: "modified" as const },
    { path: "other/two.ts", status: "modified" as const },
  ];
  const allPages = [
    ...firstPage,
    { path: "late/a/one.ts", status: "modified" as const },
    { path: "late/b/two.ts", status: "modified" as const },
  ];
  const paged = (entries: typeof allPages) => (
    <div className="flex h-[400px] w-[300px]">
      <DiffFileTree
        ariaLabel="Files"
        expansionKey="paged-pull-request"
        entries={entries}
        onSelectFile={() => {}}
      />
    </div>
  );
  {
    await using screen = await render(paged(firstPage));
    await vi.waitFor(() => expect(findTreeRow("early/one.ts")).not.toBeNull());
    await screen.rerender(paged(allPages));
    await vi.waitFor(() => expect(findTreeRow("late/a/one.ts")).not.toBeNull());
    findTreeRow("late/")!.click();
    await vi.waitFor(() => expect(findTreeRow("late/a/one.ts")).toBeNull());
  }

  await using screen = await render(paged(firstPage));
  await vi.waitFor(() => expect(findTreeRow("early/one.ts")).not.toBeNull());
  await screen.rerender(paged(allPages));
  await vi.waitFor(() => expect(findTreeRow("late/")).not.toBeNull());
  expect(findTreeRow("late/a/")).toBeNull();

  await screen.rerender(paged([...allPages, { path: "late/c/three.ts", status: "modified" }]));
  await vi.waitFor(() =>
    expect(document.querySelector("[data-surface-subheader]")?.textContent?.trim()).toBe("5"),
  );
  expect(findTreeRow("late/")).not.toBeNull();
  expect(findTreeRow("late/c/")).toBeNull();
  findTreeRow("late/")!.click();
  await vi.waitFor(() => expect(findTreeRow("late/c/three.ts")).not.toBeNull());
});

it("navigates matching files and restores folder state on Escape", async () => {
  const select = vi.fn();
  await using screen = await render(
    <div className="flex h-[400px] w-[300px]">
      <DiffFileTree
        ariaLabel="Files"
        expansionKey="search-files"
        entries={[
          { path: "src/web/index.ts", status: "modified" },
          { path: "src/server/index.ts", status: "modified" },
        ]}
        onSelectFile={select}
      />
    </div>,
  );
  const search = screen.getByRole("searchbox", { name: "Search files" });
  await vi.waitFor(() => expect(findTreeRow("src/web/index.ts")).not.toBeNull());
  findTreeRow("src/web/")!.click();
  await vi.waitFor(() => expect(findTreeRow("src/web/index.ts")).toBeNull());

  await search.fill("WEB/");
  await vi.waitFor(() => expect(findTreeRow("src/web/index.ts")).not.toBeNull());
  expect(findTreeRow("src/server/index.ts")).toBeNull();
  await expect.element(screen.getByText("1/2")).toBeVisible();
  expect(select).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(select).toHaveBeenCalledExactlyOnceWith("src/web/index.ts");

  select.mockClear();
  await search.fill("src/");
  await userEvent.keyboard("{ArrowUp}{Enter}{ArrowDown}");
  expect(select.mock.calls).toEqual([
    ["src/server/index.ts"],
    ["src/server/index.ts"],
    ["src/web/index.ts"],
  ]);
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(findTreeRow("src/web/index.ts")).toBeNull());
  expect(findTreeRow("src/server/index.ts")).not.toBeNull();
});

it("keeps filtering as more changes load and reveals files outside the search", async () => {
  const paged = (more: boolean, selectedPath: string | null = null) => (
    <div className="flex h-[400px] w-[300px]">
      <DiffFileTree
        ariaLabel="Files"
        entries={[
          { path: "one.ts", status: "modified" },
          ...(more ? [{ path: "two.ts", status: "added" as const }] : []),
        ]}
        selectedPath={selectedPath}
        onSelectFile={() => {}}
        footer={<button type="button">Load more files</button>}
      />
    </div>
  );
  await using screen = await render(paged(false));
  const search = screen.getByRole("searchbox", { name: "Search files" });
  await search.fill("two");
  await expect.element(screen.getByText("No matching files.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Load more files" })).toBeVisible();
  expect(findTreeRow("one.ts")).toBeNull();
  await screen.rerender(paged(true));
  await vi.waitFor(() => expect(findTreeRow("two.ts")).not.toBeNull());
  expect(findTreeRow("one.ts")).toBeNull();
  await screen.rerender(paged(true, "one.ts"));
  await vi.waitFor(() => expect(findTreeRow("one.ts")).not.toBeNull());
  await expect.element(search).toHaveValue("");
});
