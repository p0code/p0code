import { AccountProfileId, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addEnvironmentToProfiles,
  newAccountProfile,
  profilesMissingEnvironment,
} from "./accountProfiles.ts";

const mac = EnvironmentId.make("mac");
const box = EnvironmentId.make("box");
const personal = newAccountProfile(AccountProfileId.make("personal"), "Personal", [mac]);
const school = newAccountProfile(AccountProfileId.make("school"), "School", [mac]);
const everywhere = newAccountProfile(AccountProfileId.make("all"), "All", []);

describe("profile machines for a new environment", () => {
  it("lists only profiles that name their machines and leave the new one out", () => {
    expect(profilesMissingEnvironment([personal, school, everywhere], box)).toEqual([
      personal,
      school,
    ]);
    expect(profilesMissingEnvironment([personal, everywhere], mac)).toEqual([]);
  });

  it("adds the machine to the chosen profiles only", () => {
    const next = addEnvironmentToProfiles([personal, school, everywhere], [personal.id], box);
    expect(next.map((profile) => profile.linkedEnvironmentIds)).toEqual([[mac, box], [mac], []]);
    // A profile without a list already shows every machine, so it stays without one.
    expect(addEnvironmentToProfiles([everywhere], [everywhere.id], box)).toEqual([everywhere]);
  });
});
