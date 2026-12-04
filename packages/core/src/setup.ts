import type { Config } from '@tsugimori/config';
import type {
  AgentInstanceConfig,
  IngressConfig,
  PlatformInstanceConfig,
  SetupContext,
  SetupDependencies,
  SetupPrompt,
  SetupStep,
  StagedInstall,
  StagedLogin,
  WebhookIngress,
  WebhookStatus,
} from '@tsugimori/plugin-sdk';
import type { SetupRun, Store } from '@tsugimori/storage';

import {
  configuredOwner,
  loadConfig,
  loadSettings,
  updateSettings,
} from '@tsugimori/config';
import {
  ingressHomes,
  ingressHostnamePattern,
  namedCredentialStore,
  platformHomes,
  SetupError,
  untilAborted,
} from '@tsugimori/plugin-sdk';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { PluginRegistry } from './registry.ts';
import type { Webhooks } from './webhooks.ts';

import { EnvironmentChecks, failureText, listenerConflicts } from './checks.ts';
import { systemMessages } from './system-messages.ts';

type Category = SetupRun['category'];

export interface SetupIO {
  activateLogin?(
    target: { category: 'agent' | 'platform'; id: string },
    signal?: AbortSignal,
  ): Promise<boolean | void>;
  actor?: NonNullable<SetupRun['draft']['startedBy']>;
  approveSave?(approval: SetupSaveApproval, signal: AbortSignal): Promise<void>;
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

export interface SetupSaveApproval {
  account?: Parameters<SetupContext['reportAccount']>[0];
  id: string;
  ownerId?: string;
  steps: string[];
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
  delegated?: boolean,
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
  return [
    ...lines,
    m.saving([...saves, m.savesConfig]),
    ...(delegated ? [m.stagingPlan] : []),
    m.canCancel,
  ].join('\n');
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
    let config = await loadSettings(workspace, registry);
    const locale = io.locale ?? config.locale;
    const m = systemMessages(locale).setup;
    const authorize = (signal: AbortSignal) => {
      signal.throwIfAborted();
      io.authorize?.();
    };
    const prompt = (options: SetupPrompt, progress: string) => {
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
    const ingress = category === 'ingress';
    const singleton = category === 'plugin';
    if ((ingress || singleton) && io.delegated)
      throw new SetupError(m.ownerStep);
    if (ingress) id = 'ingress';
    if (singleton) id = kind;
    const provider = ingress
      ? registry.ingressProvider(kind, config)
      : undefined;
    const plugin =
      category === 'plugin'
        ? registry.workspacePlugins.find(({ name }) => name === kind)
        : category === 'ingress'
          ? undefined
          : registry.forInstance(category, kind);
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
    if (
      io.delegated &&
      steps.some(
        (step) =>
          (mode === 'login' ||
            step.id === 'login' ||
            step.runOnLogin ||
            step.asks?.some(({ secret }) => secret)) &&
          !step.supportsDelegatedLogin,
      )
    )
      throw new SetupError(m.setupCannotStage);
    const requiresWebhook =
      category === 'platform' && registry.requiresWebhook(kind);
    const webhookMessage = systemMessages(locale).ingress;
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
    if (
      requiresWebhook &&
      mode === 'add' &&
      kind === 'line' &&
      config.ingress?.provider &&
      !config.ingress.endpoints?.webhooks?.hostname &&
      !io.delegated
    ) {
      const signal = io.cancelSignal
        ? AbortSignal.any([io.signal, io.cancelSignal])
        : io.signal;
      const hostname = (
        await untilAborted(signal, () =>
          prompt({ text: webhookMessage.askUrl }, ''),
        )
      )
        .trim()
        .toLowerCase();
      if (!ingressHostnamePattern.test(hostname))
        throw new SetupError(webhookMessage.invalidUrl);
      const initial = await loadConfig(workspace, registry);
      const settings = initial.config.ingress;
      if (!settings?.provider || !webhooks)
        throw new SetupError(webhookMessage.use);
      const candidate: IngressConfig = {
        ...settings,
        endpoints: {
          ...settings.endpoints,
          webhooks: { ...settings.endpoints?.webhooks, hostname },
        },
      };
      const status = await webhooks.verifySetup(
        candidate,
        initial,
        signal,
        (verified) =>
          updateSettings(workspace, registry, (current) => {
            authorize(signal);
            if (!isDeepStrictEqual(current.ingress, settings))
              throw new SetupError(webhookMessage.changed);
            current.ingress = verified;
          }),
      );
      if (status.state !== 'ok')
        throw new SetupError(
          status.reason ?? webhookMessage.states[status.state],
        );
      config = await loadSettings(workspace, registry);
    }
    if (requiresWebhook && webhooks?.status().state !== 'ok')
      await webhooks?.check();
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
      ...(ingress ? [{ title: webhookMessage.verify, asks: [] }] : []),
    ];
    const inputSignal = io.cancelSignal
      ? AbortSignal.any([io.signal, io.cancelSignal])
      : io.signal;
    const showStatus = (text: string, kind: 'plan' | 'step') =>
      io.status ? io.status(text, kind) : io.show(text);
    const showPlan = (signal: AbortSignal, start: number) =>
      untilAborted(signal, () =>
        showStatus(
          planText(plan, start, locale, io.secretInput, io.delegated),
          'plan',
        ),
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
      !ingress &&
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
    const initialOptions = singleton ? config.plugins?.[kind] : undefined;
    const entry = {
      ...(existing ?? { id, kind, enabled: true }),
      ...(singleton ? { options: initialOptions ?? {} } : {}),
    };
    const draft = {
      entry,
      delegated: io.delegated || undefined,
      startedBy: io.actor,
      ...(ingress
        ? {
            ingress: { ...config.ingress, provider: kind },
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
    let installation: StagedInstall | undefined;
    let approvalRequested = false;
    let account: SetupSaveApproval['account'];
    const changedSteps = new Set<string>();
    const testTurns: (() => Promise<void>)[] = [];
    const pendingCredentials = new Map<string, string>();
    let namedStage:
      ReturnType<ReturnType<typeof namedCredentialStore>['stage']> | undefined;
    const rollback: (() => Promise<void>)[] = [];
    const activation =
      mode === 'login' && (category === 'agent' || category === 'platform')
        ? { category, id }
        : undefined;
    let activating = false;
    let saved = false;
    // Staged logins are process-local. Each new attempt starts with the live entry.
    if (mode === 'login' || singleton || io.delegated) {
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
      if (mode !== 'login' && !io.delegated && !singleton) return;
      const config = await loadSettings(workspace, registry);
      authorize(signal);
      if (
        (mode === 'login' &&
          loginTarget(config, id, locale).category !== category) ||
        !isDeepStrictEqual(
          singleton
            ? config.plugins?.[kind]
            : entries(config, category).find((entry) => entry.id === id),
          singleton ? initialOptions : existing,
        )
      )
        throw new SetupError(m.changedConfig);
    };
    const snapshot = async (candidate = false) => {
      authorize(signal);
      const config = await loadSettings(workspace, registry);
      authorize(signal);
      let entry = candidate
        ? { ...run.draft.entry, ...staged?.entry }
        : run.draft.entry;
      if (installation)
        entry = {
          ...entry,
          ...installation.entry,
          options: { ...entry.options, ...installation.entry.options },
        };
      const ctx = await this.#checks.instance(
        entry,
        category,
        config,
        ingress ? kind : id,
        plugin?.name,
      );
      if (ingress) ctx.ingress = run.draft.ingress;
      return {
        ...ctx,
        credential: (name) =>
          (candidate ? pendingCredentials.get(name) : undefined) ??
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
      ingress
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
        const current = await snapshot(true);
        const title =
          (locale === 'zh-TW' && step.localized?.[locale]) || step.title;
        const progress = m.progress(nameOffset + run.step + 1, plan.length);
        const show = (text: string, options?: { code?: string }) =>
          untilAborted(signal, () =>
            io.show(m.stepMessage(progress, text), options),
          );
        await untilAborted(signal, () =>
          showStatus(m.stepMessage(progress, title), 'step'),
        );
        let questionNumber = 0;
        const ctx: SetupContext = {
          ...current,
          delegated: io.delegated,
          get entry() {
            return installation ? current.entry : run.draft.entry;
          },
          get ingress() {
            return ingress ? run.draft.ingress : current.ingress;
          },
          signal,
          locale,
          show,
          prompt: ({ choices, questions, secret, text }) => {
            questionNumber++;
            const total = questions?.total ?? step.asks?.length ?? 0;
            const message =
              total > 1
                ? m.question(
                    // Name the step so its number is not read as the question's.
                    m.stepMessage(progress, title),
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
              ),
            );
          },
          stageLogin(login) {
            if (staged)
              throw new SetupError('This setup already has a staged login');
            staged = login;
            changedSteps.add(title);
          },
          recordCredential(name) {
            credentials.add(name);
          },
          reportAccount(identity) {
            account = identity;
            changedSteps.add(title);
          },
          writeConfig(patch) {
            authorize(signal);
            changedSteps.add(title);
            run.draft.entry = { ...run.draft.entry, ...patch.entry, id, kind };
            if (ingress && run.draft.ingress && patch.ingress)
              run.draft.ingress = { ...run.draft.ingress, ...patch.ingress };
            if (patch.ownerId !== undefined) run.draft.ownerId = patch.ownerId;
          },
          writeCredential(key, value) {
            authorize(signal);
            changedSteps.add(title);
            pendingCredentials.set(key, value);
          },
          runCheck: async (id) => {
            const item = (await check(true)).find((result) => result.id === id);
            if (!item) throw new SetupError(m.missingCheck(id));
            return item;
          },
          install: async () => {
            if (
              io.delegated &&
              plugin?.install &&
              !plugin.supportsStagedInstall
            )
              throw new SetupError(m.setupCannotStage);
            const version = await plugin?.install?.(await snapshot(), {
              stage: io.delegated
                ? (candidate) => {
                    installation = candidate;
                    changedSteps.add(title);
                  }
                : undefined,
              upgrade: false,
              signal,
            });
            if (version)
              ctx.writeConfig({
                entry: singleton
                  ? { options: { ...run.draft.entry.options, version } }
                  : { version },
              });
          },
          testTurn: async () => {
            const test = async () => {
              const candidate = await snapshot(true);
              await this.#testTurn(
                candidate.entry,
                candidate,
                signal,
                m.testFailed,
              );
            };
            if (io.delegated || staged?.activate || pendingCredentials.size)
              testTurns.push(async () => {
                await untilAborted(signal, () =>
                  showStatus(m.stepMessage(progress, title), 'step'),
                );
                await (io.measure ? io.measure(step.id, test) : test());
              });
            else await test();
          },
        };
        try {
          if (io.measure) await io.measure(step.id, async () => step.run(ctx));
          else await step.run(ctx);
        } catch (error) {
          if (!io.delegated && step.retryFrom && !signal.aborted) {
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
        if (!io.delegated && !staged && !pendingCredentials.size) {
          checkpoint = structuredClone(run);
          save();
        }
      }
      const activateNamed = async () => {
        if (!pendingCredentials.size) return;
        const credentialStore = namedCredentialStore(
          workspace,
          category,
          ingress ? kind : id,
        );
        const previous = (await credentialStore.read()) ?? {};
        const names =
          ingress && run.draft.ingress
            ? provider?.credentialNames?.(run.draft.ingress)
            : plugin?.credentialNames?.(run.draft.entry);
        namedStage = credentialStore.stage({
          ...Object.fromEntries(
            Object.entries(previous).filter(
              ([key]) => !names || names.includes(key),
            ),
          ),
          ...Object.fromEntries(pendingCredentials),
        });
        rollback.push(await namedStage.activate(authorizeSave));
      };
      if (ingress && webhooks && run.draft.ingress) {
        const initial = await loadConfig(workspace, registry);
        const candidate = run.draft.ingress;
        const checkAddress = (config: Config) => {
          const conflicts = failureText(listenerConflicts(config), locale);
          if (conflicts) throw new SetupError(conflicts);
        };
        checkAddress({ ...initial.config, ingress: candidate });
        await activateNamed();
        const verify = () =>
          webhooks.verifySetup(candidate, initial, signal, (verified) =>
            updateSettings(workspace, registry, (current) => {
              authorize(signal);
              if (!isDeepStrictEqual(current.ingress, initial.config.ingress))
                throw new SetupError(webhookMessage.changed);
              current.ingress = verified;
              checkAddress(current);
            }),
          );
        const progress = m.progress(plan.length, plan.length);
        await untilAborted(signal, () =>
          showStatus(m.stepMessage(progress, webhookMessage.verify), 'step'),
        );
        const status = await (io.measure
          ? io.measure('ingress-check', verify)
          : verify());
        authorize(signal);
        if (candidate.endpoints?.webhooks?.hostname && status.state !== 'ok') {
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
        saved = true;
        return {
          category,
          id,
          enabled: true,
          summary: candidate.endpoints?.webhooks?.hostname
            ? webhookMessage.saved
            : webhookMessage.configured,
        };
      }
      if (io.delegated) {
        if (!io.approveSave) throw new SetupError(m.ownerStep);
        if (!changedSteps.size) changedSteps.add(m.savesConfig);
        if (completion)
          changedSteps.add(
            (locale === 'zh-TW' && completion.localized?.[locale]) ||
              completion.title,
          );
        approvalRequested = true;
        await io.approveSave(
          { id, account, ownerId: run.draft.ownerId, steps: [...changedSteps] },
          signal,
        );
        await authorizeSave();
      }
      const verify = async (candidate: boolean) => {
        const failures = failureText(await check(candidate), locale);
        authorize(signal);
        if (failures) {
          if (!io.delegated && !staged && !pendingCredentials.size) {
            run.step = 0;
            checkpoint = structuredClone(run);
            save();
          }
          throw new SetupError(failures);
        }
      };
      await requireWebhook();
      await authorizeSave();
      // A plugin with candidate-only settings can test in isolation.
      const testCandidate = async () => {
        for (const testTurn of testTurns) await testTurn();
        await verify(true);
      };
      if (staged?.entry) await testCandidate();
      if (staged?.activate) rollback.push(await staged.activate(authorizeSave));
      await activateNamed();
      if (!staged?.entry) await testCandidate();
      if (installation) {
        await installation.publish(authorizeSave);
        installation = undefined;
      }
      let ownedPlatform = false;
      if (singleton) {
        const options = run.draft.entry.options ?? {};
        await updateSettings(workspace, registry, (current) => {
          authorize(signal);
          if (!isDeepStrictEqual(current.plugins?.[kind], initialOptions))
            throw new SetupError(m.changedConfig);
          current.plugins = { ...current.plugins, [kind]: options };
        });
        rollback.push(() =>
          updateSettings(workspace, registry, (current) => {
            const plugins = current.plugins;
            if (!plugins || !isDeepStrictEqual(plugins[kind], options)) return;
            if (initialOptions) plugins[kind] = initialOptions;
            else delete plugins[kind];
          }),
        );
      } else if (
        mode === 'add' ||
        !isDeepStrictEqual(existing, run.draft.entry) ||
        run.draft.ownerId !== undefined
      ) {
        let previousOwner: string | undefined;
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
            previousOwner = config.owner[id];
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
        if (mode === 'login' || io.delegated || rollback.length) {
          rollback.push(() =>
            updateSettings(workspace, registry, (config) => {
              const list = entries(config, category);
              const index = list.findIndex((entry) => entry.id === id);
              if (!isDeepStrictEqual(list[index], run.draft.entry)) return;
              if (existing) list[index] = existing;
              else list.splice(index, 1);
              if (
                run.draft.ownerId !== undefined &&
                config.owner[id] === run.draft.ownerId
              ) {
                if (previousOwner === undefined) delete config.owner[id];
                else config.owner[id] = previousOwner;
              }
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
      if (
        mode === 'add' &&
        !io.cancelSignal?.aborted &&
        !approvalRequested &&
        !(io.delegated && (staged || pendingCredentials.size || installation))
      )
        throw error;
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
        try {
          await namedStage?.dispose(saved);
        } finally {
          await staged?.dispose?.(
            saved,
            this.#checks.context(entry).runCommand,
          );
        }
      } finally {
        try {
          await installation?.dispose();
        } finally {
          const current = store.getSetupRun(run.id);
          if (current?.lease === lease)
            store.saveSetupRun(
              { ...current, lease: null, leaseUntil: 0 },
              lease,
            );
        }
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
                ingressHomes(workspace),
                join(workspace, 'data', 'previews'),
                join(workspace, 'data', 'webhooks'),
              ],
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
