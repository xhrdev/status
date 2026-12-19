#!/usr/bin/env node
/**
 * Moves the pinned @xhrdev/examples to the current head of its master branch.
 *
 *   npm run bump-examples            # bump to master, install, re-sync
 *   npm run bump-examples -- --check # report only, exit 1 if behind
 *   npm run bump-examples -- --sha=<sha>
 *
 * The pin is a sha rather than a tag because the examples repo publishes
 * neither releases nor tags today. If it starts to, prefer the tag: point
 * `--sha` at it and the tarball url takes `refs/tags/<tag>` just as happily.
 *
 * Nothing here is automatic on purpose. The examples repo is the definition of
 * every solver protocol this service checks, so moving the pin can change what
 * "green" means — that belongs in a commit someone reviewed, with `make ci`
 * having run the checks against the new code.
 */
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

const repo = 'xhrdev/examples';
const dependency = '@xhrdev/examples';

const tarballUrl = (ref: string): string =>
  `https://github.com/${repo}/archive/${ref}.tar.gz`;

const flag = (name: string): string | undefined =>
  process.argv
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.split('=')
    .slice(1)
    .join('=');

type PackageJson = { devDependencies: Record<string, string> };

const readPin = async (): Promise<{ pkg: PackageJson; sha: string }> => {
  const pkg = JSON.parse(await readFile('package.json', 'utf8')) as PackageJson;
  const current = pkg.devDependencies[dependency];

  if (!current)
    throw new Error(`${dependency} is not in package.json devDependencies`);

  const sha = /\/archive\/(?:refs\/(?:tags|heads)\/)?(.+)\.tar\.gz$/.exec(
    current
  )?.[1];

  if (!sha)
    throw new Error(
      `could not read a ref out of the ${dependency} pin: ${current}`
    );

  return { pkg, sha };
};

/** `gh` is already how the rest of this repo talks to GitHub, and it carries auth. */
const gh = async (path: string): Promise<unknown> => {
  const { stdout } = await run('gh', ['api', path]);
  return JSON.parse(stdout) as unknown;
};

const { pkg, sha: current } = await readPin();

const target =
  flag('sha') ??
  ((await gh(`repos/${repo}/commits/master`)) as { sha: string }).sha;

if (current === target) {
  console.log(`${dependency} is already at ${current.slice(0, 12)} (master)`);
  process.exit(0);
}

// What actually changed. Worth reading before trusting a green build: a change
// to the solver protocol here is a change to what this service measures.
const { commits } = (await gh(
  `repos/${repo}/compare/${current}...${target}`
)) as { commits: { commit: { message: string }; sha: string }[] };

console.log(
  `${dependency}: ${current.slice(0, 12)} -> ${target.slice(0, 12)} (${commits.length} commit${commits.length === 1 ? '' : 's'})\n`
);
for (const { commit, sha } of commits)
  console.log(`  ${sha.slice(0, 12)}  ${commit.message.split('\n')[0]}`);

if (process.argv.includes('--check')) {
  console.log('\n--check: not writing anything');
  process.exitCode = 1;
} else {
  pkg.devDependencies[dependency] = tarballUrl(target);
  await writeFile('package.json', `${JSON.stringify(pkg, null, 2)}\n`);

  console.log('\ninstalling...');
  await run('npm', ['install', '--force', '--ignore-scripts']);

  console.log('syncing src/examples...');
  await run('npm', ['run', 'sync-examples']);

  console.log(
    `\ndone. run \`make ci\` — it runs the checks against the demo box, which is
the only thing that actually tells you the new examples still solve.`
  );
}
