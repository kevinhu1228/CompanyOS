/**
 * A merge or a revert can carry other change requests: the requests below it
 * in a stack. Its answer names a carried request only when the caller may
 * read it (`projectReadView`, the test GET applies): `also_merged`,
 * `also_reverted`, and the carrier that `409 CR_REVERT_CARRIED` names
 * (`carried_by`). Every carried row is still written: those commits landed,
 * and a Manager's GET shows it.
 *
 * PERSON holds every Manager action but `project.members.manage`, so PERSON
 * reads only their own work and the sessions they may open. The Manager reads
 * the whole project.
 *
 * Real HTTP routes, real PostgreSQL, a real local git upstream, and session
 * tokens minted by the production mint.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createPersonWorld, type PersonWorld } from './helpers/session-token-person';

let w: PersonWorld;

interface Ref {
  cr_id: string;
  number: number;
}

interface ReadBody {
  change_request: { status: string; revert?: { commit_sha: string } };
}

beforeAll(async () => {
  w = await createPersonWorld('cr-carried-read-view');
});

afterAll(async () => {
  await w.remove();
});

describe("the answer names only the carried requests the caller may read", () => {
  test("PERSON merges and reverts a request that carries a Manager's private request: the answers do not name it; its row is merged and reverted, which the Manager's GET shows", async () => {
    const managers = await w.world.session('builder', w.world.MANAGER);
    const hidden = await w.openedBy(managers, 'hidden-low');
    const own = await w.world.session('mykortix', w.PERSON);
    const top = await w.openedBy(own, 'member-top', managers.branch);
    expect((await w.send('GET', `${hidden.number}`, w.person)).status).toBe(404);

    const merged = await w.send('POST', `${top.number}/merge`, w.person, {});
    const mergeBody = (await merged.json()) as { also_merged: Ref[] };
    expect(merged.status, JSON.stringify(mergeBody)).toBe(200);
    expect(mergeBody.also_merged).toEqual([]);
    const afterMerge = await w.send('GET', `${hidden.number}`, w.manager);
    expect(afterMerge.status).toBe(200);
    expect(((await afterMerge.json()) as ReadBody).change_request.status).toBe('merged');

    const reverted = await w.send('POST', `${top.number}/revert`, w.person, {});
    const revertBody = (await reverted.json()) as { also_reverted: Ref[]; revert: { commit_sha: string } };
    expect(reverted.status, JSON.stringify(revertBody)).toBe(200);
    expect(revertBody.also_reverted).toEqual([]);
    const afterRevert = await w.send('GET', `${hidden.number}`, w.manager);
    expect(afterRevert.status).toBe(200);
    expect(((await afterRevert.json()) as ReadBody).change_request.revert?.commit_sha).toBe(revertBody.revert.commit_sha);
  });

  test("PERSON reverts their request that a Manager's private request carried: 409 CR_REVERT_CARRIED names no request and main does not move; the Manager's refusal names the carrier", async () => {
    const own = await w.world.session('mykortix', w.PERSON);
    const low = await w.openedBy(own, 'member-low');
    const managers = await w.world.session('builder', w.world.MANAGER);
    const top = await w.openedBy(managers, 'hidden-top', own.branch);
    const merged = await w.send('POST', `${top.number}/merge`, w.manager, {});
    const mergeBody = (await merged.json()) as { also_merged: Ref[] };
    expect(merged.status, JSON.stringify(mergeBody)).toBe(200);
    expect(mergeBody.also_merged.map((cr) => cr.number)).toEqual([low.number]);
    expect((await w.send('GET', `${top.number}`, w.person)).status).toBe(404);

    const tip = w.world.tip('main');
    const refused = await w.send('POST', `${low.number}/revert`, w.person, {});
    const body = (await refused.json()) as { code?: string; error?: string; carried_by?: Ref };
    expect(refused.status, JSON.stringify(body)).toBe(409);
    expect(body.code).toBe('CR_REVERT_CARRIED');
    expect(body.carried_by).toBeUndefined();
    expect(body.error).not.toMatch(new RegExp(`#${top.number}\\b`));
    expect(JSON.stringify(body)).not.toContain(top.crId);
    expect(w.world.tip('main')).toBe(tip);

    const managerRefused = await w.send('POST', `${low.number}/revert`, w.manager, {});
    const managerBody = (await managerRefused.json()) as { code?: string; carried_by?: Ref };
    expect(managerRefused.status, JSON.stringify(managerBody)).toBe(409);
    expect(managerBody.code).toBe('CR_REVERT_CARRIED');
    expect(managerBody.carried_by).toEqual({ cr_id: top.crId, number: top.number });
    expect(w.world.tip('main')).toBe(tip);
  });
});
