/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from a local bare repository): with the flag `config_volume` on and a
 * config volume row whose head names no volume version (`head`), every
 * config reader route, the folder archive and the file read answer git's
 * config, and no route calls Platinum. One check of the head decides the
 * store for all of them: Platinum would read `at=head` as the volume's live
 * head. Flag on and a head: `integration-config-volume-readers.test.ts`.
 *
 * The fixtures and the suite are `helpers/config-volume-readers.ts`: each
 * workspace's git and config volume hold different config, so every answer
 * names its store.
 */
import { gitRouteSuite } from './helpers/config-volume-readers';

gitRouteSuite('badhead', 'kortix-cv-readers-badhead-');
