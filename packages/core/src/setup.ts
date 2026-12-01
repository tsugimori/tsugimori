import type { Config } from '@tsugimori/config';
import type {
  AgentInstanceConfig,
  PlatformInstanceConfig,
  SetupContext,
  SetupDependencies,
  SetupPrompt,
  SetupStep,
  StagedLogin,
  WebhookConfig,
  WebhookIngress,
  WebhookStatus,
} from '@tsugimori/plugin-sdk';
import type { SetupRun, Store } from '@tsugimori/storage';

import {
  configuredOwner,
  loadConfig,
  loadSettings,
  updateSettings,
  webhookListen,
  writeCredential,
} from '@tsugimori/config';
import { platformHomes, setupCode, SetupError } from '@tsugimori/plugin-sdk';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { PluginRegistry } from './registry.ts';
import type { Webhooks } from './webhooks.ts';

import { untilAborted } from './abort.ts';
import { EnvironmentChecks, failureText, listenerConflicts } from './checks.ts';
import { systemMessages } from './system-messages.ts';

type Category = SetupRun['category'];

export interface SetupIO {
  activateLogin?(
    target: { category: 'agent' | 'platform'; id: string },
    signal?: AbortSignal,
  ): Promise<boolean | void>;
  actor?: NonNullable<SetupRun['draft']['startedBy']>;
  authorize?(): void;
  cancelSignal?: AbortSignal;
  delegated?: boolean;
  locale?: Config['locale'];
  measure?<T>(step: string, run: () => Promise<T>): Promise<T>;
  originAdapterId?: string;
  prompt(options: SetupPrompt, progress: string): Promise<string>;
  secretInput?: 'terminal';
  show(text: string, options?: { code?: string }): Promise<void>;
  signal: AbortSignal;
  /**
   * Show the setup plan or the current step line. Chat setup keeps both in one
   * edited message; without this method they are shown like other text.
   */
  status?(text: string, kind: 'plan' | 'step'): Promise<void>;
  waitForAttach?(id: string): Promise<void>;
  webhookStatus?(): Promise<WebhookStatus>;
}

export class SetupCancelled extends SetupError {}

export class SetupOwnerConfirmation extends SetupError {
  readonly request: SetupRequest;

  constructor(message: string, request: SetupRequest) {
    super(message);
    this.request = request;
  }
}

export type SetupRequest =
  | { category: Category; id?: string; kind: string; mode: 'add' }
  | { id: string; mode: 'login' };

const validId = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
const leaseLength = 30_000;

interface Dependencies extends SetupDependencies {
  registry: PluginRegistry;
  store: Store;
  webhookIngress?: WebhookIngress;
  webhooks?: Webhooks;
  workspace: string;
}

function entries(config: Config, category: Category) {
  return category === 'agent'
    ? config.agents
    : category === 'platform'
      ? config.platforms
      : [];
}

export function loginTarget(
  config: Config,
  id: string,
  locale: Config['locale'],
) {
  const agent = config.agents.find((entry) => entry.id === id);
  const platform = config.platforms.find((entry) => entry.id === id);
  const m = systemMessages(locale).setup;
  if (!validId.test(id)) throw new SetupError(m.invalidId);
  if (agent && platform) throw new SetupError(m.ambiguousLogin);
  if (agent) return { category: 'agent' as const, kind: agent.kind };
  if (platform) return { category: 'platform' as const, kind: platform.kind };
  throw new SetupError(m.loginMissing);
}

function suggestedId(config: Config, category: Category, kind: string) {
  const used = new Set(entries(config, category).map(({ id }) => id));
  if (category === 'platform') {
    let id: string;
    do id = randomBytes(3).toString('hex');
    while (used.has(id));
    return id;
  }
  if (!used.has(kind)) return kind;
  let suffix = 2;
  while (used.has(`${kind}-${suffix}`)) suffix++;
  return `${kind}-${suffix}`;
}

function planText(
  steps: readonly Pick<SetupStep, 'asks' | 'localized' | 'saves' | 'title'>[],
  start: number,
  locale: Config['locale'],
  secretInput?: SetupIO['secretInput'],
) {
  const m = systemMessages(locale).setup;
  const lines = [m.plan];
  const saves: string[] = [];
  const privateInput = secretInput === 'terminal' ? m.hiddenInput : m.private;
  for (const [index, step] of steps.entries()) {
    if (index < start) continue;
    const title =
      locale === 'zh-TW'
        ? (step.localized?.[locale] ?? step.title)
        : step.title;
    const asks = step.asks?.map(
      ({ text, localized, secret }) =>
        (locale === 'zh-TW' ? (localized?.[locale] ?? text) : text) +
        (secret ? privateInput : ''),
    );
    lines.push(
      `${index + 1}. ${title} · ${asks?.join(' / ') || (asks ? m.automatic : m.unspecified)}`,
    );
    if (step.saves)
      saves.push(
        m.savesAfter(
          index + 1,
          locale === 'zh-TW'
            ? (step.saves.localized?.[locale] ?? step.saves.text)
            : step.saves.text,
        ),
      );
  }
  return [...lines, m.saving([...saves, m.savesConfig]), m.canCancel].join(
    '\n',
  );
}

export class GuidedSetup {
  readonly #deps: Dependencies;
  readonly #checks: EnvironmentChecks;

  constructor(deps: Dependencies) {
    this.#deps = deps;
    this.#checks = new EnvironmentChecks(
      deps,
      deps.workspace,
      deps.webhooks ?? deps.webhookIngress,
    );
  }

  async run(request: SetupRequest, io: SetupIO) {
    const { store, registry, workspace, webhooks } = this.#deps;
    const { mode } = request;
    const delegatedLogin = mode === 'login' && io.delegated;
    let config = await loadSettings(workspace, registry);
    const locale = io.locale ?? config.locale;
    const m = systemMessages(locale).setup;
    let handOffAdd: (() => never) | undefined;
    const requireOwner = () => {
      if (!io.delegated) return;
      handOffAdd?.();
      throw new SetupError(m.ownerStep);
    };
    const authorize = (signal: AbortSignal) => {
      signal.throwIfAborted();
      io.authorize?.();
    };
    const prompt = (
      options: SetupPrompt,
      progress: string,
      loginCode?: true,
    ) => {
      if (options.secret && !(delegatedLogin && loginCode)) requireOwner();
      const { choices, secret, text } = options;
      const values = systemMessages(locale).choices.values;
      return io.prompt(
        io.secretInput === 'terminal' && !secret && choices?.length
          ? {
              ...options,
              text: `${text}\n${values(choices.map(({ value }) => value).join(' / '))}`,
            }
          : options,
        progress,
      );
    };
    let id = request.id;
    if (id !== undefined && !validId.test(id))
      throw new SetupError(m.invalidId);
    const { category, kind } =
      mode === 'login' ? loginTarget(config, request.id, locale) : request;
    const webhook = category === 'webhook';
    if (webhook) {
      requireOwner();
      id = 'webhooks';
    }
    const provider = webhook ? webhooks?.provider(kind) : undefined;
    const plugin = webhook ? undefined : registry.forInstance(category, kind);
    const steps = (provider?.setupSteps ?? plugin?.setupSteps ?? []).filter(
      (step) => mode === 'add' || step.id === 'login' || step.runOnLogin,
    );
    if (!steps.length)
      throw new SetupError(m.noSteps(mode === 'login', category, kind));
    if (
      mode === 'login' &&
      category === 'platform' &&
      id === io.originAdapterId
    )
      throw new SetupError(m.loginFromAnotherPlatform);
    const ownerLogin = (): never => {
      const command = setupCode(`/login ${id}`);
      throw new SetupError(m.ownerLogin(command));
    };
    if (delegatedLogin && steps.some((step) => !step.supportsDelegatedLogin))
      ownerLogin();
    const requiresWebhook =
      category === 'platform' && registry.requiresWebhook(kind);
    const webhookMessage = systemMessages(locale).webhook;
    const requireWebhook = async () => {
      if (!requiresWebhook) return;
      const status = webhooks?.status() ??
        (await io.webhookStatus?.()) ?? { state: 'unconfigured' };
      if (status.state !== 'ok') {
        const reason = status.reason
          ? webhookMessage.failed(status.reason)
          : webhookMessage.states[status.state];
        throw new SetupError(
          webhookMessage.blocked(kind === 'line' ? 'LINE' : kind, reason),
        );
      }
    };
    await requireWebhook();
    const completion = mode === 'add' ? plugin?.setupComplete : undefined;
    const nameQuestion = id === undefined;
    const nameOffset = nameQuestion ? 1 : 0;
    const plan = [
      ...(nameQuestion
        ? [
            {
              title: m.nameTitle,
              asks: [
                {
                  text:
                    category === 'platform' && kind === 'line'
                      ? m.lineNameQuestion
                      : m.nameQuestion,
                },
              ],
            },
          ]
        : []),
      ...steps,
      ...(completion ? [completion] : []),
      ...(webhook ? [{ title: webhookMessage.verify, asks: [] }] : []),
    ];
    const inputSignal = io.cancelSignal
      ? AbortSignal.any([io.signal, io.cancelSignal])
      : io.signal;
    const showStatus = (text: string, kind: 'plan' | 'step') =>
      io.status ? io.status(text, kind) : io.show(text);
    const showPlan = (signal: AbortSignal, start: number) =>
      untilAborted(signal, () =>
        showStatus(planText(plan, start, locale, io.secretInput), 'plan'),
      );
    if (id === undefined) {
      try {
        await showPlan(inputSignal, 0);
        const suggested = suggestedId(config, category, kind);
        const progress = m.progress(1, plan.length);
        let reason: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          const question = m.askName(suggested);
          const ask = () =>
            untilAborted(inputSignal, () =>
              prompt(
                {
                  choices: [{ value: 'default', label: suggested }],
                  text: m.stepMessage(
                    progress,
                    reason ? `${reason} ${question}` : question,
                  ),
                },
                progress,
              ),
            );
          const answer = (
            await (io.measure ? io.measure('instance-name', ask) : ask())
          ).trim();
          const candidate =
            !answer || answer === '-' || answer.toLowerCase() === 'default'
              ? suggested
              : answer;
          config = await loadSettings(workspace, registry);
          inputSignal.throwIfAborted();
          reason = !validId.test(candidate)
            ? m.invalidId
            : entries(config, category).some((item) => item.id === candidate)
              ? m.configuredId
              : undefined;
          if (!reason) {
            id = candidate;
            break;
          }
        }
        if (id === undefined) throw new SetupError(reason ?? m.invalidId);
      } catch (error) {
        if (io.cancelSignal?.aborted) throw new SetupCancelled(m.cancelled([]));
        throw error;
      }
    }
    if (io.delegated && mode === 'add')
      handOffAdd = () => {
        throw new SetupOwnerConfirmation(m.ownerStep, {
          mode,
          category,
          kind,
          id,
        });
      };
    const existing = entries(config, category).find((item) => item.id === id);
    const key = JSON.stringify([mode, category, id]);
    const previous = store.getSetupRun(key);
    if (
      io.delegated &&
      previous &&
      previous.status === 'pending' &&
      (!previous.draft.delegated ||
        !isDeepStrictEqual(previous.draft.startedBy, io.actor))
    )
      throw new SetupError(m.busy);
    if (
      !webhook &&
      previous?.status === 'pending' &&
      previous.draft.entry.kind !== kind
    )
      throw new SetupError(m.pendingId);
    if (
      mode === 'add' &&
      existing &&
      !(
        previous?.status === 'pending' &&
        previous.step === steps.length &&
        existing.kind === kind
      )
    )
      throw new SetupError(m.configuredId);
    const now = Date.now();
    const lease = randomUUID();
    const entry = { ...(existing ?? { id, kind, enabled: true }) };
    const draft = {
      entry,
      delegated: io.delegated || undefined,
      startedBy: io.actor,
      ...(webhook
        ? {
            webhooks: {
              ...(config.webhooks?.provider === kind
                ? config.webhooks
                : undefined),
              provider: kind as WebhookConfig['provider'],
              listen: webhookListen(config),
            },
          }
        : {}),
    };
    authorize(inputSignal);
    const run = store.claimSetupRun(
      {
        id: key,
        category,
        mode,
        lease,
        leaseUntil: now + leaseLength,
        step: 0,
        status: 'pending',
        draft: structuredClone(draft),
      },
      now,
      io.delegated,
    );
    if (!run) throw new SetupError(m.busy);
    const lost = new AbortController();
    const signal = AbortSignal.any([
      io.signal,
      lost.signal,
      ...(io.cancelSignal ? [io.cancelSignal] : []),
    ]);
    const credentials = new Set<string>();
    let staged: StagedLogin | undefined;
    const pendingEnv = new Map<string, string>();
    const rollback: (() => Promise<void>)[] = [];
    const activation =
      mode === 'login' && category !== 'webhook' ? { category, id } : undefined;
    let activating = false;
    let saved = false;
    // Staged logins are process-local. Each new attempt starts with the live entry.
    if (mode === 'login') {
      run.step = 0;
      run.draft = structuredClone(draft);
    }
    let checkpoint = structuredClone(run);
    const save = () => {
      checkpoint.leaseUntil = Date.now() + leaseLength;
      if (!store.saveSetupRun(checkpoint, lease))
        throw new SetupError(m.leaseExpired);
    };
    const heartbeat = setInterval(() => {
      try {
        if (!signal.aborted) save();
      } catch (error) {
        lost.abort(error);
      }
    }, leaseLength / 3);
    heartbeat.unref();
    const authorizeSave = async () => {
      authorize(signal);
      if (mode !== 'login') return;
      const config = await loadSettings(workspace, registry);
      authorize(signal);
      const target = loginTarget(config, id, locale);
      if (
        target.category !== category ||
        !isDeepStrictEqual(
          entries(config, category).find((entry) => entry.id === id),
          existing,
        )
      )
        throw new SetupError(m.changedConfig);
    };
    const snapshot = async (candidate = false) => {
      authorize(signal);
      const { config, env } = await loadConfig(workspace, registry);
      authorize(signal);
      const entry = candidate
        ? { ...run.draft.entry, ...staged?.entry }
        : run.draft.entry;
      const ctx = this.#checks.context(entry, env, config);
      if (webhook) ctx.webhooks = run.draft.webhooks;
      return {
        ...ctx,
        credential: (name) =>
          (candidate ? pendingEnv.get(name) : undefined) ??
          ctx.credential(name),
        fetch: (input, init) => {
          const caller =
            init?.signal ??
            (input instanceof Request ? input.signal : undefined);
          return ctx.fetch(input, {
            ...init,
            signal: caller ? AbortSignal.any([signal, caller]) : signal,
          });
        },
        runCommand: (command, options) =>
          ctx.runCommand(command, {
            ...options,
            signal: options?.signal
              ? AbortSignal.any([signal, options.signal])
              : signal,
          }),
      } satisfies ReturnType<EnvironmentChecks['context']>;
    };
    const check = async (candidate = false) =>
      webhook
        ? []
        : (
            await this.#checks.plugin(
              plugin,
              await snapshot(candidate),
              `${category}/${id}`,
              category,
            )
          ).filter(
            (item) =>
              !requiresWebhook || !item.capabilities?.includes('webhook'),
          );
    try {
      if (!nameQuestion) await showPlan(signal, run.step);
      if (mode === 'add' && !existing) {
        const current = await loadSettings(workspace, registry);
        if (entries(current, category).some((item) => item.id === id))
          throw new SetupError(m.configuredId);
      }
      for (const step of steps.slice(run.step)) {
        if (
          step.id === 'login' ||
          step.runOnLogin ||
          step.asks?.some(({ secret }) => secret)
        )
          handOffAdd?.();
        const current = await snapshot();
        const progress = m.progress(nameOffset + run.step + 1, plan.length);
        const show = (text: string, options?: { code?: string }) =>
          untilAborted(signal, () =>
            io.show(m.stepMessage(progress, text), options),
          );
        await untilAborted(signal, () =>
          showStatus(
            m.stepMessage(
              progress,
              (locale === 'zh-TW' && step.localized?.[locale]) || step.title,
            ),
            'step',
          ),
        );
        let questionNumber = 0;
        const ctx: SetupContext = {
          ...current,
          ...(delegatedLogin && {
            delegatedLogin: {
              requireOwner: () => {
                const command = setupCode(`/login ${id}`);
                throw new SetupOwnerConfirmation(m.ownerLogin(command), {
                  mode: 'login',
                  id,
                });
              },
              authorizeSave,
            },
          }),
          get entry() {
            return delegatedLogin ? entry : run.draft.entry;
          },
          get webhooks() {
            return webhook ? run.draft.webhooks : current.webhooks;
          },
          signal,
          locale,
          show,
          prompt: ({ choices, loginCode, questions, secret, text }) => {
            questionNumber++;
            const total = questions?.total ?? step.asks?.length ?? 0;
            const message =
              total > 1
                ? m.question(
                    progress,
                    questionNumber,
                    total,
                    text,
                    questions?.maximum,
                  )
                : m.stepMessage(progress, text);
            return untilAborted(signal, () =>
              prompt(
                {
                  choices: secret ? undefined : choices,
                  secret,
                  text: message,
                },
                progress,
                loginCode,
              ),
            );
          },
          stageLogin(login) {
            if (staged)
              throw new SetupError('This setup already has a staged login');
            staged = login;
          },
          recordCredential(name) {
            credentials.add(name);
          },
          writeConfig(patch) {
            if (delegatedLogin) ownerLogin();
            authorize(signal);
            run.draft.entry = { ...run.draft.entry, ...patch.entry, id, kind };
            if (webhook && run.draft.webhooks && patch.webhooks)
              run.draft.webhooks = { ...run.draft.webhooks, ...patch.webhooks };
            if (patch.ownerId !== undefined) {
              requireOwner();
              run.draft.ownerId = patch.ownerId;
            }
          },
          writeEnv: async (key, value) => {
            requireOwner();
            authorize(signal);
            if (mode === 'login' || staged) pendingEnv.set(key, value);
            else {
              await writeCredential(workspace, key, value);
              credentials.add(key);
            }
          },
          runCheck: async (id) => {
            const item = (await check()).find((result) => result.id === id);
            if (!item) throw new SetupError(m.missingCheck(id));
            return item;
          },
          install: async () => {
            if (delegatedLogin) ownerLogin();
            const version = await plugin?.install?.(await snapshot(), {
              upgrade: false,
              signal,
            });
            if (version) ctx.writeConfig({ entry: { version } });
          },
          testTurn: async () => {
            const candidate = await snapshot(true);
            await this.#testTurn(
              candidate.entry,
              candidate,
              signal,
              m.testFailed,
            );
          },
        };
        try {
          if (io.measure) await io.measure(step.id, async () => step.run(ctx));
          else await step.run(ctx);
        } catch (error) {
          if (step.retryFrom && !signal.aborted) {
            const retry = steps.findIndex(({ id }) => id === step.retryFrom);
            if (retry >= 0 && retry < run.step) {
              checkpoint.step = retry;
              save();
            }
          }
          throw error;
        }
        authorize(signal);
        run.step++;
        // A later process must redo the login if its staged candidate is gone.
        if (!staged && !pendingEnv.size) {
          checkpoint = structuredClone(run);
          save();
        }
      }
      if (webhook && webhooks && run.draft.webhooks) {
        const initial = await loadConfig(workspace, registry);
        const candidate = {
          ...run.draft.webhooks,
          listen: webhookListen(initial.config),
        };
        const checkAddress = (config: Config) => {
          const conflicts = failureText(listenerConflicts(config), locale);
          if (conflicts) throw new SetupError(conflicts);
        };
        checkAddress({ ...initial.config, webhooks: candidate });
        const verify = () =>
          webhooks.verifySetup(candidate, initial, signal, (verified) =>
            updateSettings(workspace, registry, (current) => {
              authorize(signal);
              if (
                !isDeepStrictEqual(current.webhooks, initial.config.webhooks) ||
                webhookListen(current) !== verified.listen
              )
                throw new SetupError(webhookMessage.changed);
              current.webhooks = verified;
              checkAddress(current);
            }),
          );
        const progress = m.progress(plan.length, plan.length);
        await untilAborted(signal, () =>
          showStatus(m.stepMessage(progress, webhookMessage.verify), 'step'),
        );
        const status = await (io.measure
          ? io.measure('webhook-check', verify)
          : verify());
        authorize(signal);
        if (status.state !== 'ok') {
          run.step = 0;
          run.draft = structuredClone(draft);
          run.status = 'cancelled';
          checkpoint = structuredClone(run);
          save();
          throw new SetupError(
            status.reason ?? webhookMessage.states[status.state],
          );
        }
        run.status = 'complete';
        checkpoint = structuredClone(run);
        save();
        return { category, id, enabled: true, summary: webhookMessage.saved };
      }
      const verify = async (candidate: boolean) => {
        const failures = failureText(await check(candidate), locale);
        authorize(signal);
        if (failures) {
          if (!staged && !pendingEnv.size) {
            run.step = 0;
            checkpoint = structuredClone(run);
            save();
          }
          throw new SetupError(failures);
        }
      };
      const checkBeforeActivation = !staged?.activate || Boolean(staged.entry);
      if (checkBeforeActivation) await verify(true);
      await requireWebhook();
      await authorizeSave();
      if (staged?.activate) rollback.push(await staged.activate(authorizeSave));
      if (!checkBeforeActivation) await verify(true);
      for (const [key, value] of pendingEnv) {
        authorize(signal);
        if (process.env[key] !== undefined && process.env[key] !== value)
          throw new SetupError(m.loginCredentialOverride);
        rollback.push(await writeCredential(workspace, key, value));
      }
      let ownedPlatform = false;
      if (
        !delegatedLogin &&
        (mode === 'add' || !isDeepStrictEqual(existing, run.draft.entry))
      ) {
        await updateSettings(workspace, registry, (config) => {
          authorize(signal);
          const list = entries(config, category);
          const index = list.findIndex((item) => item.id === id);
          if (mode === 'login') {
            const current = loginTarget(config, id, locale);
            if (
              current.category !== category ||
              !isDeepStrictEqual(list[index], existing)
            )
              throw new SetupError(m.changedConfig);
          }
          if (index < 0 && mode === 'add') list.push(run.draft.entry);
          else if (
            index >= 0 &&
            list[index]?.kind === kind &&
            (mode === 'login' || existing)
          )
            list[index] = run.draft.entry;
          else throw new SetupError(m.changedConfig);
          if (run.draft.ownerId !== undefined) {
            requireOwner();
            Object.defineProperty(config.owner, id, {
              value: run.draft.ownerId,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          }
          ownedPlatform =
            category === 'platform' &&
            configuredOwner(config, id, kind) !== undefined;
        });
        if (existing && mode === 'login') {
          rollback.push(() =>
            updateSettings(workspace, registry, (config) => {
              const list = entries(config, category);
              const index = list.findIndex((entry) => entry.id === id);
              if (isDeepStrictEqual(list[index], run.draft.entry))
                list[index] = existing;
            }),
          );
        }
      }
      authorize(signal);
      if (activation && rollback.length) {
        activating = Boolean(io.activateLogin);
        const attached = await io.activateLogin?.(activation, signal);
        if (attached === false) activating = false;
        if (
          (attached === false || !io.activateLogin) &&
          activation.category === 'platform' &&
          run.draft.entry.enabled !== false
        ) {
          await this.#testReceiver(
            run.draft.entry,
            await snapshot(),
            signal,
            m.loginActivationFailed,
          );
        }
        authorize(signal);
      }
      if (ownedPlatform) store.deletePairingCode(id);
      run.status = 'complete';
      checkpoint = structuredClone(run);
      save();
      saved = true;
      let summary: string | undefined;
      if (completion) {
        if (requiresWebhook && io.waitForAttach)
          await untilAborted(signal, () => io.waitForAttach!(id));
        const progress = m.progress(plan.length, plan.length);
        const complete = async () =>
          completion.run({
            ...(await snapshot()),
            signal,
            locale,
            prompt: ({ choices, secret, text }) =>
              untilAborted(signal, () =>
                prompt(
                  {
                    choices: secret ? undefined : choices,
                    secret,
                    text: m.stepMessage(progress, text),
                  },
                  progress,
                ),
              ),
          });
        summary = await (io.measure
          ? io.measure('setup-complete', complete)
          : complete());
      }
      return {
        category,
        id,
        enabled: run.draft.entry.enabled !== false,
        summary,
        summaryOnly: requiresWebhook && !!completion,
      };
    } catch (error) {
      if (saved) {
        if (io.cancelSignal?.aborted)
          throw new SetupCancelled(m.completeCancelled(id));
        throw new SetupError(m.completeFailed(id), { cause: error });
      }
      const rollbackErrors = [];
      for (const undo of rollback.reverse()) {
        try {
          await undo();
        } catch (failure) {
          rollbackErrors.push(failure);
        }
      }
      if (activating && activation) {
        try {
          await io.activateLogin?.(activation);
        } catch (failure) {
          rollbackErrors.push(failure);
        }
      }
      if (rollbackErrors.length)
        throw new AggregateError(
          [error, ...rollbackErrors],
          'Could not restore the previous login',
        );
      if (mode !== 'login' && !io.cancelSignal?.aborted) throw error;
      if (
        !store.saveSetupRun(
          {
            ...run,
            draft,
            status: 'cancelled',
            step: 0,
            lease: null,
            leaseUntil: 0,
          },
          lease,
        )
      )
        throw new SetupError(m.leaseExpired);
      if (io.cancelSignal?.aborted)
        throw new SetupCancelled(m.cancelled([...credentials]));
      throw error;
    } finally {
      clearInterval(heartbeat);
      try {
        await staged?.dispose?.(
          saved,
          this.#checks.context(entry, new Map()).runCommand,
        );
      } finally {
        const current = store.getSetupRun(run.id);
        if (current?.lease === lease)
          store.saveSetupRun({ ...current, lease: null, leaseUntil: 0 }, lease);
      }
    }
  }

  async #testReceiver(
    entry: PlatformInstanceConfig,
    ctx: ReturnType<EnvironmentChecks['context']>,
    setupSignal: AbortSignal,
    errorMessage: string,
  ) {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      setupSignal,
      controller.signal,
      AbortSignal.timeout(15_000),
    ]);
    try {
      const adapter = await this.#deps.registry.platform(entry.kind)(
        entry,
        ctx,
      );
      try {
        await untilAborted(signal, () =>
          adapter.start({
            emit: async () => {},
            ready: new Promise<void>(() => {}),
            signal,
          }),
        );
        if (adapter.login === 'required') throw new SetupError(errorMessage);
      } finally {
        controller.abort();
        await adapter.stop();
      }
    } catch {
      throw new SetupError(errorMessage);
    }
  }

  async #testTurn(
    entry: AgentInstanceConfig,
    ctx: ReturnType<EnvironmentChecks['context']>,
    outerSignal: AbortSignal,
    errorMessage: string,
  ) {
    const { registry, workspace, testAgent } = this.#deps;
    const signal = AbortSignal.any([outerSignal, AbortSignal.timeout(60_000)]);
    if (testAgent) return testAgent(entry, ctx, signal);
    const runtime = join(workspace, 'runtime');
    await mkdir(runtime, { recursive: true, mode: 0o700 });
    const workdir = await mkdtemp(join(runtime, 'test-turn-'));
    try {
      const agent = await registry.agent(entry.kind)(entry, ctx);
      try {
        const events = agent.run(
          {
            context: [
              {
                content: 'Reply with the word pong.',
                source: 'message',
                trust: 'owner',
              },
            ],
            model: typeof entry.model === 'string' ? entry.model : 'default',
            thinking:
              typeof entry.thinking === 'string' ? entry.thinking : undefined,
            serviceTier: entry.serviceTier,
            purpose: 'summary',
            sandbox: {
              workdir,
              writable: [],
              denyRead: [
                join(workspace, '.env'),
                join(workspace, 'agents'),
                platformHomes(workspace),
              ],
              network: 'none',
            },
            signal,
            tools: [],
            toolsDisabled: true,
            workdir,
          },
          {
            requestApproval: async () => false,
            supplements: (async function* () {})(),
          },
        );
        let response = false;
        for await (const event of events) {
          if (event.type === 'error') throw event.error;
          if (event.type === 'text.final' && event.text.trim()) response = true;
        }
        if (!response) throw new Error('Empty test response');
      } finally {
        await agent.stop?.();
      }
    } catch {
      throw new SetupError(errorMessage);
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  }
}
