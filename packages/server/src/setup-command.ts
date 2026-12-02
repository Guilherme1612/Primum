import { existsSync } from 'node:fs';
import { join } from 'node:path';

const suggestions: readonly (readonly [lockFile: string, command: string])[] = [
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'],
  ['yarn.lock', 'yarn install'],
  ['bun.lock', 'bun install --frozen-lockfile'],
  ['bun.lockb', 'bun install --frozen-lockfile'],
  ['package-lock.json', 'npm ci'],
  ['Cargo.lock', 'cargo fetch'],
  ['uv.lock', 'uv sync --frozen'],
  ['poetry.lock', 'poetry install'],
  ['Gemfile.lock', 'bundle install'],
  ['composer.lock', 'composer install'],
  ['go.sum', 'go mod download'],
  ['packages.lock.json', 'dotnet restore --locked-mode'],
];

export function suggestSetupCommand(mainCheckout: string): string | null {
  return suggestions.find(([lockFile]) => existsSync(join(mainCheckout, lockFile)))?.[1] ?? null;
}
