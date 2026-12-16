import type { Config, SandboxNetworkMode } from '@tsugimori/config';
import type {
  CheckResult,
  UpdateHealthFailure,
  UpdateProposal,
  UpdateReport,
} from '@tsugimori/launcher/protocol';
import type { JobStatus, SandboxCapabilities } from '@tsugimori/plugin-sdk';
import type { BotNoticeKind } from '@tsugimori/storage';

import { pairingCodeHours } from '@tsugimori/auth';
import {
  installCommand,
  updateCommitLimit,
} from '@tsugimori/launcher/protocol';
import { setupCode as c, linkPart } from '@tsugimori/plugin-sdk';

import type { GitIdentity } from './runner-protocol.ts';
import type { PreviousStop } from './startup-state.ts';

/** Shell-quotes a value for a command the owner copies. */
const shellWord = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** ` --<prefix>-name '…' --<prefix>-email '…'` for a chosen git identity. */
const gitFlags = (git: GitIdentity | undefined, prefix: string) =>
  git
    ? ` --${prefix}-name ${shellWord(git.name)} --${prefix}-email ${shellWord(git.email)}`
    : '';

const messages = {
  en: {
    environment: 'Environment checks failed:',
    hostPrograms: {
      doctorTitle: (program: string) => `Host program ${program}`,
      doctorFound: (path: string) => `Found at ${path}.`,
      doctorMissing: (required: boolean, features: readonly string[]) =>
        `Not found on PATH. ${required ? 'Required' : 'Optional'}; without it these stop working: ${features.join('; ')}.`,
      doctorHint: (program: string, url?: string) =>
        `Install ${program}${url ? ` (${url})` : ''}, then run tsugimori doctor again.`,
      imagesNotConverted: (refs: readonly string[]) =>
        `${refs.length === 1 ? 'An image was' : `${refs.length} images were`} not converted because host ffmpeg is missing, so you cannot see ${refs.length === 1 ? 'it' : 'them'}: ${refs.join(', ')}. If the image matters, say so and mention that the gateway host needs ffmpeg.`,
      imageRef: (messageId: string, index: number) =>
        `message ${messageId} attachment ${index + 1}`,
      downloadedImage:
        'The downloaded image was not converted for this model because host ffmpeg is missing.',
      mediaFrames:
        'Video frames are unavailable because host ffmpeg is missing.',
      mediaDownload:
        'Host ffmpeg is missing, so this media or range cannot be downloaded.',
      stickerIndex: 'Sticker indexing needs host ffmpeg, which is missing.',
      previewDefault: (program: string) =>
        `Sent with the default preview image because host ${program} is missing.`,
      conversionNeeded: (program: string) =>
        `Not sent: this format must be converted for the platform, but host ${program} is missing.`,
      missing: (program: string) =>
        `Host ${program} is missing. Run tsugimori doctor on the gateway host for the install command.`,
    },
    loginExpiry: {
      subject: (kind: 'agent' | 'runner', id: string) =>
        `${kind === 'agent' ? 'Agent' : 'Runner'} ${c(id)}`,
      soon: (subject: string, at: string, days: number) =>
        `${subject}'s login expires on ${at}, in ${days} ${days === 1 ? 'day' : 'days'}.`,
      expired: (subject: string, at: string) =>
        `${subject}'s login expired on ${at}.`,
      agentImpact: (runners: readonly string[], ended: boolean) =>
        `${runners.length ? `Chats it answers and jobs on runner ${runners.map((id) => c(id)).join(', ')}, which shares this login,` : 'Chats it answers'} ${ended ? 'no longer work' : 'stop working then'} until you log in again.`,
      runnerImpact: (ended: boolean) =>
        `Jobs on this runner ${ended ? 'no longer start' : 'stop starting then'} until you log in again.`,
      action: (id: string) =>
        `Tap the button or run ${c(`/setup login ${id}`)} to log in again.`,
      button: 'Log in again',
    },
    otherChatsOwnerOnly:
      'Only the owner can have the agent read other chats. Tell the sender politely that reading another chat needs a quick request from the owner. This chat’s own history stays available through history.search and history.read.',
    workspaceLayout: {
      startOnce: `This workspace uses an earlier layout. Run ${c('tsugimori start')} once to convert it, then run this command again.`,
      earlierGateway:
        'A gateway from an earlier release is still running in this workspace. Stop it, then start again to convert the workspace.',
    },
    startup: (revision: string, previousStop: PreviousStop) =>
      `Gateway started${revision ? ` (version ${revision})` : ''}.` +
      {
        clean: ' The gateway shut down normally last time.',
        first: '',
        unexpected:
          ' The gateway did not shut down normally last time (it may have crashed or been forcibly stopped).',
      }[previousStop],
    bootloaderOutdated: (command: string) =>
      `The bootloader changed. Re-run the installer:\n${c(command)}`,
    update: {
      title: 'Framework update available',
      ownerRequired:
        'Only the owner or an operator with the matching update grant can manage updates.',
      usage: `Use ${c('/update')} to check now, ${c('/update auto on|off')} to switch automatic updates, or ${c('/update interval <minutes>')} to set how often checks run.`,
      intervalMinimum: (minutes: number) =>
        `The check interval must be at least ${minutes} minutes.`,
      check: (current: string, result: CheckResult) => {
        const latest = result.latest?.slice(0, 7);
        if (result.status === 'failed')
          return `Current version ${current}. The latest version could not be checked: ${result.detail}`;
        if (latest === current) return `Already up to date (${current}).`;
        const line = `Current version ${current}, latest version ${latest ?? 'unknown'}.`;
        return result.status === 'busy'
          ? `${line} An update check or deployment is already running.`
          : line;
      },
      settings: (enabled: boolean, minutes: number) =>
        `Automatic updates are ${enabled ? 'on' : 'off'}. Checks run every ${minutes} minutes.`,
      versions: (from: string, to: string, count: number) =>
        `Current version ${from} → new version ${to} (${count} ${count === 1 ? 'commit' : 'commits'})`,
      more: (count: number) => `…and ${count} more`,
      migrations: 'Includes database migrations.',
      noMigrations: 'No database changes.',
      approvalEffect:
        'The new version is built and checked in the background. If you approve, the switch waits until the gateway is idle, then the gateway restarts for a few seconds. If health checks fail, the gateway automatically restores the database and switches back.',
      compare: (url: string) => `Compare on GitHub: ${linkPart(url)}`,
      reply: 'Reply yes to approve or no to deny.',
      previouslyFailed: (sha: string) =>
        `Update ${sha} previously failed and is skipped.`,
      awaitingApproval: (sha: string) =>
        `Update ${sha} is awaiting owner approval.`,
      updated: (sha: string) => `Updated to ${sha}.`,
      automaticallyUpdated: 'Framework automatically updated',
      markedFailed: (sha: string) =>
        `Revision ${sha} is marked as failed and will be skipped on future checks.`,
      rolledBack: (sha: string, reason: string) =>
        `Rolled back to ${sha}: ${reason}`,
      rollbackUnhealthy: (detail: string) => `Rollback unhealthy: ${detail}`,
      healthFailed: (detail: string) => `Health checks failed: ${detail}`,
      launcherFailed: (detail?: string) =>
        detail ? `Launcher failed: ${detail}` : 'Update failed.',
      health: {
        revisionMismatch: (sha: string) =>
          `The gateway revision does not match ${sha}.`,
        schemaMismatch: 'The database schema does not match the release.',
        timedOut: 'The gateway health check timed out.',
        gatewayError: (detail: string) => `Gateway check error: ${detail}`,
        unattached: (detail: string) => `Unattached: ${detail}`,
      },
      revisionChanged: 'The deployed revision changed after approval.',
      builtRevisionChanged: 'The built revision changed before deployment.',
      idleTimeout: (minutes: number) =>
        `Update stopped after waiting ${minutes} minutes for the gateway to become idle.`,
      backupFailed: (detail: string) => `Database backup failed\n${detail}`,
      switchFailed: (detail: string) => `Slot switch failed\n${detail}`,
      buildFailed: (step: string, detail: string) =>
        `${step} failed\n${detail}`,
      buildSteps: {
        build: 'build',
        check: 'check',
        checkout: 'checkout',
        clean: 'clean',
        fetch: 'fetch',
        install: 'install',
      },
      checkFailed: (detail: string) => `Update check failed: ${detail}`,
    },
    pairing: {
      success: 'Owner paired.',
      invalid: 'Pairing code is invalid or expired.',
      useNew: `Usage: ${c('/setup pair new')} <adapterId>`,
      directOnly: `Use ${c('/setup pair new')} in a direct message.`,
      unknown: (id: string) => `Unknown adapter: ${c(id)}.`,
      platformOnly: (id: string) =>
        `${c(id)} is an agent. Pairing requires a platform adapter.`,
      owned: (id: string) => `${c(id)} already has an owner.`,
      code: (id: string, code: string, link?: string) =>
        `Send this exact line in a direct message to the new bot (${c(id)}) within ${pairingCodeHours} hours:\n${c(`/setup pair ${code}`)}${link ? `\n${linkPart(link)}` : ''}`,
      sentPrivately: 'I sent the pairing code in a direct message.',
      sentToOwner: (id: string) =>
        `I sent the pairing code for ${c(id)} to the owner’s direct message.`,
      ownerUnavailable: 'I couldn’t reach the owner’s direct message.',
      sendFailed: (id: string) =>
        `I couldn’t deliver the pairing code privately. Use ${c(`/setup pair new ${id}`)} in a direct message to try again.`,
      retryWhenRunning: (id: string) =>
        `Once the platform is running, use ${c(`/setup pair new ${id}`)} in a direct message to get a pairing code if it still has no owner.`,
    },
    ingress: {
      states: {
        unconfigured: 'Unconfigured',
        checking: 'Checking',
        ok: 'OK',
        failed: 'Failed',
      },
      probe: 'Public webhook probe',
      check: 'Check again',
      providers: 'Choose an ingress provider.',
      askUrl:
        'Enter the public webhook hostname (for example hooks.example.com).',
      invalidUrl: 'Enter a valid DNS hostname.',
      missingProvider: (id: string) => `Ingress provider ${id} is unavailable.`,
      unreachable: (error: string) =>
        `The gateway is unreachable from the public URL: ${error}`,
      wrongTarget: (status: number) =>
        `The public URL returned an unexpected response (HTTP ${status}). Check the tunnel route to this tsugimori gateway.`,
      suffix: ' (needs webhook)',
      blocked: (kind: string, state: string) =>
        `${kind} needs a publicly reachable webhook. Webhook is currently ${state}. Use /setup add ingress or /ingress check.`,
      failed: (reason: string) => `check failed: ${reason}`,
      verify: 'Verify ingress publications and the public webhook probe',
      saved:
        'Configured ingress endpoints are published and the public webhook probe passed.',
      configured: 'Ingress provider configured.',
      inactiveEndpoint: 'No active publication for this configured endpoint.',
      endpointFailed: (name: string, reason: string) => `${name} · ${reason}`,
      verificationFailed: 'Ingress setup verification failed.',
      restored: 'Previous ingress settings and credentials were restored.',
      restoreFailed:
        'Could not fully restore the previous ingress configuration.',
      restoreCredentialsFailed:
        'Could not restore the previous ingress credentials.',
      restorePublicationsFailed:
        'Could not re-ensure the previous ingress publications.',
      checked: (age: string) => `Checked ${age}`,
      nextRetry: (date: string) => `Next retry at ${date}.`,
      use: `Use ${c('/ingress')} or ${c('/ingress check')}. Set up ingress with ${c('/setup add ingress')}.`,
      notConfigured: `Ingress is not configured. Use ${c('/setup add ingress')}.`,
      changed: `Ingress settings changed during setup. Run ${c('/setup add ingress')} again.`,
      occupied:
        'The webhook listener is already in use. Run /ingress check in the running gateway.',
    },
    addUsage: `Usage: ${c('/setup add')} <agent|platform> <kind> [--id <id>], ${c('/setup add ingress')} [provider] or ${c('/setup add runner')} [here|remote] [--id <id>]. Omit --id to choose a name during setup.`,
    loginUsage: `Usage: ${c('/setup login')} <id|ingress|runner>`,
    setupUsage: `Usage: ${c('/setup add')}, ${c('/setup login')}, ${c('/setup remove')}, ${c('/setup runner <runner> host-gh on|off')} or ${c('/setup pair new')}`,
    allowlisted: 'Chat allowlisted.',
    removedFromAllowlist: 'Chat removed from the allowlist.',
    allowlistOn: 'This chat is on the allowlist.',
    allowlistOff: 'This chat is not on the allowlist.',
    allowlistUsage: `Use ${c('/allowlist')}, ${c('/allowlist add')}, or ${c('/allowlist remove')}. In a thread, ${c('/allowlist reset')} makes it follow its parent chat's allowlist again.`,
    allowlistReset: (allowed: boolean) =>
      `This thread follows its parent chat's allowlist again, so it is ${allowed ? 'allowlisted' : 'not allowlisted'}.`,
    allowlistResetUnavailable: `${c('/allowlist reset')} works only in a thread that follows its parent chat.`,
    agentUnavailable: 'That agent is not attached.',
    noAgent: 'No agent is attached.',
    taskFailed: (reason: string) =>
      `The task could not be completed: ${reason}`,
    taskQueued: (ahead: number) =>
      `Queued, ${ahead} ${ahead === 1 ? 'task' : 'tasks'} ahead`,
    botNotices: {
      kinds: {
        'choice-feedback': 'The bot’s result of a choice or approval',
        menu: 'A menu from the bot',
        progress: 'A progress message from the bot',
        'progress-status': 'A progress status from the bot',
        'setup-notice': 'A setup notice from the bot',
        'setup-result': 'A setup result from the bot',
        'setup-secret': 'A setup prompt from the bot',
      } satisfies Record<BotNoticeKind, string>,
      notSaved:
        'This is a system message; its content was not saved because it may contain sensitive data.',
    },
    taskThinking: (elapsed: string) => `Thinking… ${elapsed}`,
    taskPreparingTool: (tool: string, elapsed: string) =>
      `Preparing ${tool}… ${elapsed}`,
    settingLabels: {
      provider: 'Provider',
      model: 'Model',
      thinking: 'Effort',
      serviceTier: 'Fast',
    },
    choices: {
      answer: (label: string) => `Selected: ${label}`,
      cancelled: 'Selection cancelled.',
      expired: 'Selection expired.',
      failed: 'The selection could not be completed.',
      unavailable: 'This selection is unavailable.',
      values: (values: string) => `Choices: ${values}`,
      addKind: (category: string) =>
        `Choose a plugin for ${c(`/setup add ${category}`)}.`,
      noPlugins: (category: string) => `No ${category} plugins are installed.`,
      page: (page: number, total: number) => `Page ${page} of ${total}`,
      previous: 'Previous',
      next: 'Next',
    },
    settingSources: {
      chat: 'this chat',
      agent: 'agent config',
      default: 'default',
    },
    settingCurrent: (label: string, value: string, source: string) =>
      `${label}: ${value} (${source})`,
    settingSet: (label: string, value: string) => `${label} set to ${value}.`,
    settingCleared: (label: string) => `${label} override cleared.`,
    agentOverridesCleared: (labels: string) =>
      `Cleared overrides unsupported by this agent: ${labels}.`,
    modelProviders: (names: string) => `Providers: ${names}`,
    providerModels: (id: string) => `Choose a model for ${id}.`,
    providerModelDefault: 'Using the provider’s default model.',
    modelRouteCleared: 'Provider and model overrides cleared.',
    thinkingUsage: (levels: string) =>
      `Usage: ${c('/thinking')} <${levels}|default>`,
    thinkingUnsupported:
      'This agent does not support reasoning effort overrides.',
    fastUsage: `Usage: ${c('/fast')} <on|off|default>`,
    fastUnsupported: 'This agent does not support fast mode.',
    fastOn: 'on',
    fastOff: 'off',
    unset: 'default',
    compactUsage: `Usage: ${c('/compact')}`,
    compactUnsupported: 'This agent does not support session compaction.',
    compactNoSession: 'There is no active agent session in this chat.',
    compactSkipped:
      'The agent did not compact the session. It may need more conversation history.',
    compactFailed: 'The agent could not compact the session.',
    compactSuccess: 'Agent session compacted.',
    contextUsage: `Usage: ${c('/context')}`,
    stopUsage: `Usage: ${c('/stop')}`,
    jobs: {
      started:
        'The job runs in the background, and this chat is woken when the job asks a question or finishes. Do not wait for it. Finish the rest of this request and reply now.',
      chatLimit: (limit: number) =>
        `This chat already has ${limit} running background jobs. Wait for one to finish or cancel one first.`,
      totalLimit: (limit: number) =>
        `The gateway already has ${limit} running background jobs. Wait for one to finish first.`,
      timeout: (max: number) =>
        `A background job timeout can be at most ${max} ms.`,
      foregroundTimeout: (max: number) =>
        `A foreground command timeout can be at most ${max} ms. Use background: true for longer commands.`,
      exclusive: 'background and backgroundPort cannot be used together.',
      ticketOwnerOnly:
        'Only the owner can start or manage background jobs in a ticket thread. Tell the sender this needs the owner.',
      empty: 'No background jobs in this chat.',
      title: 'Background jobs in this chat:',
      status: {
        queued: 'queued',
        running: 'running',
        waiting_input: 'waiting for answer',
        waiting_quota: 'paused for usage limit',
        interrupted: 'interrupted',
        done: 'done',
        failed: 'failed',
        cancelled: 'cancelled',
        timed_out: 'timed out',
      } satisfies Record<JobStatus, string>,
      line: (
        id: string,
        status: string,
        duration: string,
        exit: number | null,
        label: string,
      ) =>
        `${c(id)} · ${status} · ${duration}${exit === null ? '' : ` · exit ${exit}`} · ${label}`,
      progress: (label: string, elapsed: string) =>
        `⏳ Background job running · ${elapsed} · ${label}`,
      cancelled: (id: string) => `Cancelled background job ${c(id)}.`,
      notFound: (id: string) => `No background job ${c(id)} in this chat.`,
      notRunning: (id: string) => `Background job ${c(id)} is not running.`,
      usage: `Usage: ${c('/jobs')} [cancel <id>]`,
      reason: {
        runner_offline: (id: string) => `runner ${id} offline`,
        runner_busy: (id: string, detail: string) =>
          `runner ${id} full (${detail})`,
        resources: (_id: string, detail: string) =>
          `waiting for resources: ${detail}`,
        agent_login: (id: string) => `waiting for Claude login on ${id}`,
        updating: (id: string) => `runner ${id} updating`,
      } as Record<string, (id: string, detail: string) => string>,
      quotaUntil: (time: string) => `resumes at ${time}`,
      offline: 'runner offline',
      minutes: (hours: number, minutes: number) =>
        hours ? `${hours} h ${minutes} min` : `${minutes} min`,
      stallCommand: (command: string, running: string) =>
        `running ${command} · ${running}`,
      stallQuiet: (quiet: string) => `no new output for ${quiet}`,
      progressHeader: (
        id: string,
        title: string,
        runner: string,
        state: string,
        elapsed: string,
      ) => `job ${c(id)} · ${title} · ${runner} · ${state} · ${elapsed}`,
      runnerLine: (
        id: string,
        status: string,
        duration: string,
        runner: string,
        ticket: string,
        label: string,
      ) =>
        `${c(id)} · ${status} · ${duration} · ${runner}${ticket ? ` · ${ticket}` : ''} · ${label}`,
      question: (
        id: string,
        ticket: string,
        question: string,
        proposal: string,
      ) =>
        `Job ${c(id)}${ticket ? ` (${ticket})` : ''} needs your decision:\n${proposal}\nReply to this message to answer.\n\nThe lead's question:\n${question}`,
      answered: (answer: string) => `Answered: ${answer}`,
      ownerOnly: 'Runner jobs can only be started and managed by the owner.',
      noRunner: `No runner is registered. Add one with ${c('/setup add runner')}.`,
      pickRunner: (list: string) =>
        `Several runners are registered: ${list}. Pass runner.`,
      unknownRunner: (id: string, list: string) =>
        `There is no runner ${c(id)}. Registered runners: ${list}.`,
      runnerLimit: (limit: number) =>
        `The gateway already has ${limit} unfinished runner jobs. Wait for some to finish first.`,
      runnerTimeout: (max: number) => `timeoutMinutes can be at most ${max}.`,
      needsRepo:
        'repo is required unless continue names an earlier job or query is true.',
      unknownRepo: (repo: string, projects: string) =>
        `repo ${c(repo)} is neither a git URL nor a registered project. Registered projects: ${projects}.`,
      continueActive: (id: string) =>
        `Job ${c(id)} has not ended yet. Answer or cancel it before continuing it.`,
      continueRunner: (id: string, runner: string) =>
        `Job ${c(id)} ran on runner ${c(runner)}; a continue job runs there too.`,
      branchBusy: (id: string, label: string, branch: string) =>
        `Job ${c(id)} (${label}) is still working on branch ${c(branch)} of this repo. Wait for it to end, answer it or cancel it instead of starting another job on the same branch.`,
      badBranch: (branch: string) =>
        `${c(branch)} is not a usable job branch. Use a new branch name, not the base or main.`,
      noDiff: (id: string) =>
        `Job ${c(id)} is a query and has no branch, so it has no diff.`,
      continueMissing: (id: string) =>
        `There is no runner job ${c(id)} in this chat to continue.`,
      ticketDiscussing: (ticket: number) =>
        `Ticket #${ticket} is still being discussed. Decide the requirements first, or split the decided parts into a child ticket.`,
      unknownTicket: (ticket: number) => `There is no ticket #${ticket}.`,
      ticketUnavailable: (ticket: number) =>
        `Ticket #${ticket} is not available in this chat.`,
      continueTicket: (id: string, ticket: null | number) =>
        ticket === null
          ? `Job ${c(id)} belongs to no ticket, and a continue job stays that way. Leave out ticket, or start a new job for the ticket.`
          : `Job ${c(id)} belongs to ticket #${ticket}, and a continue job stays on it. Leave out ticket, or start a new job for the other ticket.`,
      notWaiting: (id: string, status: string) =>
        `Job ${c(id)} has no open question (status ${status}).`,
      jobEnded: (id: string, status: string) =>
        `Job ${c(id)} has ended (status ${status}), so the supplement was not delivered. Start a job with continue: ${id} to give it to the same lead.`,
      supplementNeedsUpdate: (runner: string) =>
        `Runner ${c(runner)} runs an older version that cannot take a supplement for a running job. It updates once its jobs have finished; until then wait for the job to end and continue it, or cancel it and continue it.`,
      notRunnerJob: (id: string) => `Job ${c(id)} is not a runner job.`,
      runnerOffline: (id: string) =>
        `Runner ${c(id)} is not connected, so this cannot reach it now.`,
      execOwnerOnly:
        'Only the owner can have me ssh to another host through a runner.',
      execBadHost: (unsafe: boolean) =>
        unsafe
          ? 'host must not start with - or contain whitespace.'
          : 'host must be user@host or user@host:port.',
      execBusy: (runner: string, limit: number) =>
        `Runner ${c(runner)} already runs ${limit} direct commands. Try again when one has finished.`,
      execNeedsUpdate: (runner: string) =>
        `Runner ${c(runner)} runs an older version without direct commands. It updates once its jobs have finished; try again after that.`,
      execFailed: (detail: string) =>
        `The command could not run on the runner:\n${detail}`,
      execCut: (kept: number, total: number) =>
        `[cut: first ${kept} of ${total} bytes]`,
      prNotLoggedIn: (tool: 'gh' | 'glab', runner: string) =>
        `${c(tool)} is not logged in on runner ${c(runner)}, so this job will stop after pushing its branch and will not open a ${tool === 'gh' ? 'pull request' : 'merge request'}.`,
      ghRoundNote: (runner: string) =>
        `${c('gh')} is not logged in on runner ${c(runner)}, so no pull request was opened. The owner got a ${c('gh')} login code in the DM; once it is authorized, the gateway continues this job to open the pull request and DMs the owner. Do not ask the owner to open it or to choose another delivery mode.`,
      prGhLogin: (runner: string) =>
        `${c('gh')} is not logged in on runner ${c(runner)}. The owner gets a ${c('gh')} login code in the DM (one login per runner). This job stops after pushing its branch; once the owner authorizes, the gateway continues it to open the pull request. Do not ask the owner to open it.`,
      reviewFindingsOpen: (ticket: number, findings: string[]) =>
        `Change jobs of ticket #${ticket} wait until each finding of its requirements review is handled: write a requirements version that names it in handles, or log with ticket.decide one sentence on why you keep it, with handles. Read-only queries are not affected. Open findings:\n${findings.map((line) => `- ${line}`).join('\n')}`,
      escalateNoDirection:
        'no_direction is not forwarded with job.escalate, because the job would stop and wait. Answer with job.reply so the lead goes on with your proposal, then ask the owner with ticket.ask (category no_direction) and change course if the answer differs.',
      escalated:
        'The question was sent to the owner. Their reply goes straight to the job.',
      noEscalationTarget:
        'The question could not be posted: this chat cannot receive messages now.',
      ownerAdds: (text: string) => `Owner adds: ${text}`,
      replyFailed: (detail: string) =>
        `The reply could not be delivered to the job: ${detail}`,
    },
    runners: {
      plan: 'Steps: 1. name 2. where it runs 3. gh and glab in its image 4. git identity for its commits 5. pairing code to your DM 6. run the command on the machine 7. (if gh is chosen) once paired, log gh in or skip',
      name: (suggested: string) =>
        `Runner ID: ${c(suggested)}. For another ID, use ${c('/setup add runner --id <id>')}.`,
      replacesStuck: (id: string) =>
        `This replaces ${c(id)}, which did not finish pairing; its old token stops working.`,
      reusesStuck: (id: string) =>
        `This reuses ${c(id)}, which did not finish pairing.`,
      usage: `Usage: ${c('/setup add runner')} [here|remote] [--id <id>] [--tools none|gh|glab|gh,glab] [--git machine|<name> <email>]`,
      gitStep:
        'Which git identity should the runner commit with? It is the runner’s own identity; each project’s commit identity decides whether the machine’s global git identity is added as a co-author or used instead.',
      gitHere: (identity: string) =>
        `This host’s global git identity is ${c(identity)}.`,
      gitHereMissing:
        'This host has no global git identity, so type the one to use.',
      gitRemote:
        'The button uses the machine’s global git identity, which the install command reads there.',
      gitMachineLabel: 'the machine’s git identity',
      gitTyped: (command: string) => `For another identity: ${c(command)}`,
      codeNotSent: (id: string) =>
        `I couldn’t deliver the pairing code for runner ${c(id)} privately. Send me a direct message, then run ${c(`/setup add runner remote --id ${id}`)} again.`,
      noListener: 'The webhook listener does not run on this host.',
      localExists: (id: string) =>
        `Runner ${c(id)} already runs on this host; it is kept.`,
      unknown: (id: string, list: string) =>
        `There is no runner ${c(id)}. Registered runners: ${list}.`,
      removalPlan: (id: string, jobs: string[]) =>
        [
          `Remove runner ${c(id)}:`,
          '- revoke its token and close its connection',
          jobs.length
            ? `- cancel ${jobs.length} unfinished jobs, each waking its chat: ${jobs.join(', ')}`
            : '- no unfinished jobs to cancel',
          '- keep the job history',
        ].join('\n'),
      removeUsage: `Usage: ${c('/setup remove runner <id>')}`,
      where: `Where will this runner run? This host (${c('here')}) or another machine (${c('remote')}).`,
      thisHost: 'this host',
      anotherMachine: 'another machine',
      tools: `Install the GitHub CLI (${c('gh')}) and GitLab CLI (${c('glab')}) in the runner's image? Leads use them to open pull or merge requests. Once the runner is paired, I ask in your DM whether to log ${c('gh')} in now; later it is ${c('/setup login <runner> gh')}. A ${c('glab')} login goes in ${c('runner.share')} or ${c('runner.env')}.`,
      noTools: 'none',
      bothTools: 'gh + glab',
      code: (url: string, code: string, tools: string, git?: GitIdentity) =>
        `Run this on the machine within 24 hours:\n${c(`${installCommand} -s -- --runner ${url} ${code} --runner-tools ${tools}${gitFlags(git, 'runner-git')}`)}\nWhere Tsugimori is already installed:\n${c(`tsugimori runner connect ${url} ${code} --tools ${tools}${gitFlags(git, 'git')}`)}`,
      codeSent: (id: string) =>
        `The pairing code for runner ${c(id)} is in your DM.`,
      localStarted: (id: string) =>
        `Setting up runner ${c(id)} on this host. I will post here when it connects.`,
      localFailed: (id: string, detail: string) =>
        `Runner ${c(id)} could not be set up on this host:\n${detail}`,
      connected: (
        id: string,
        backend: string,
        agents: string,
        max: number,
        key: string,
      ) =>
        `Runner ${c(id)} connected: ${backend}, ${agents}, up to ${max} jobs. SSH key to add as a deploy key with write access:\n${c(key)}\nLeads push with this key. Delivery ${c('pr')} also needs ${c('gh')} logged in on the runner (${c(`/setup login ${id} gh`)}), or ${c('glab')} or a token, to open the pull or merge request; ${c('direct')} needs the base branch to accept this key's pushes.`,
      needsIngress: `A remote runner needs the public webhook endpoint. Set up ingress with ${c('/setup add ingress')} first.`,
      loginPrompt: (id: string, url: string, code: string) =>
        `Runner ${c(id)} needs a Claude login. Open ${linkPart(url)}${code ? ` and enter ${c(code)}` : ''}, then reply to this message with the code.`,
      loginSecretPrompt: (id: string, method: string) =>
        `Runner ${c(id)} needs a Claude ${method}. Reply to this message with it; the reply is not kept in history.`,
      loginKeyPrompt: (id: string) =>
        `Runner ${c(id)} needs an Anthropic API key (it starts with ${c('sk-ant-')}). Reply to this message with it; the reply is not kept in history. If the key covers the whole organization, I will then ask for the workspace ID (${c('wrkspc_…')}); you can cancel at any time.`,
      loginWorkspacePrompt: (id: string) =>
        `The API key for runner ${c(id)} covers the whole organization. Reply to this message with the workspace ID to use (it starts with ${c('wrkspc_')}), or with ${c('cancel')}.`,
      loginWorkspaceNotFound: (id: string) =>
        `The API key for runner ${c(id)} cannot access that workspace. Check the workspace ID and reply to this message with it again, or with ${c('cancel')}.`,
      loginKeyInvalid: (id: string) =>
        `Runner ${c(id)} could not log in to Claude: that is not an Anthropic API key (it starts with ${c('sk-ant-')}).`,
      loginKeyRejected: (id: string) =>
        `Runner ${c(id)} could not log in to Claude: Claude did not accept the API key. Nothing was saved.`,
      loginKeyForbidden: (id: string, detail: string) =>
        `Runner ${c(id)} could not log in to Claude: this key has no permission to call Claude. Check its role or scope. Nothing was saved.\nAPI error: ${detail}`,
      loginKeyUnverified: (id: string, status: string, detail: string) =>
        `Runner ${c(id)} could not verify the API key right now. Try again later. Nothing was saved. (status: ${status})\nAPI error: ${detail}`,
      loginCancelled: (id: string) =>
        `The Claude login of runner ${c(id)} was cancelled. Nothing was saved.`,
      loginModelNotFound: (id: string, model: string) =>
        `Runner ${c(id)} could not check the API key: the API does not know the model ID ${c(model)}. Check the runner's ${c('agent.model')} setting; the key and workspace were not the problem. Nothing was saved.`,
      loginDone: (id: string, account: string) =>
        `Runner ${c(id)} is logged in to Claude as ${account}.`,
      loginFailed: (id: string, detail: string) =>
        `Runner ${c(id)} could not log in to Claude: ${detail}`,
      loginUsage: `Usage: ${c('/setup login <runner>')} [login|token|api-key] for Claude, ${c('/setup login <runner> gateway')} to follow the gateway's Claude login again (runner on this host), or ${c('/setup login <runner> gh')} and ${c('/setup login <runner> gh cancel')} for the GitHub CLI`,
      loginShared: (id: string) =>
        `Runner ${c(id)} runs on this host and follows the gateway's Claude login, so it takes no browser login of its own. To give it its own login, use ${c(`/setup login ${id} api-key`)} or ${c(`/setup login ${id} token`)}; to change the gateway's, use ${c('/setup login <agent>')}.`,
      loginGatewayRemote: (id: string) =>
        `Runner ${c(id)} runs on another machine, so it cannot follow the gateway's Claude login; it keeps its own. Change it with ${c(`/setup login ${id}`)}.`,
      loginFollowsGateway: (id: string) =>
        `Runner ${c(id)} follows the gateway's Claude login again; its own login was removed. New jobs use the gateway's login.`,
      loginStarted: (id: string) =>
        `Asked runner ${c(id)} to start a Claude login. The link comes to your DM.`,
      gh: {
        started: (id: string) =>
          `Asked runner ${c(id)} to start a ${c('gh')} login. The code comes to your DM.`,
        prompt: (id: string, url: string, code: string, minutes: number) =>
          `Runner ${c(id)} needs a GitHub CLI (${c('gh')}) login.\n1. Open ${url}\n2. Enter the code ${c(code)}\n3. Press Authorize\nThe code is valid for ${minutes} minutes. Jobs that stopped after pushing their branch because of this login continue to open their pull requests once it succeeds.`,
        cancelButton: 'Cancel',
        regenerateButton: 'New code',
        offer: (id: string) =>
          `Runner ${c(id)} has ${c('gh')} but is not logged in to it. Log in now? Delivery ${c('pr')} needs it to open pull requests.`,
        loginButton: 'Log in',
        skipButton: 'Skip',
        offerSkipped: (id: string) =>
          `Skipped. Log runner ${c(id)} in to ${c('gh')} later with ${c(`/setup login ${id} gh`)}.`,
        done: (id: string) => `Runner ${c(id)} is logged in to ${c('gh')}.`,
        failed: (id: string, detail: string) =>
          `Runner ${c(id)} could not log in to ${c('gh')}: ${detail}`,
        cancelled: (id: string) =>
          `The ${c('gh')} login of runner ${c(id)} was cancelled, as you asked with ${c(`/setup login ${id} gh cancel`)}. To log in later: ${c(`/setup login ${id} gh`)}`,
        expired: (id: string) =>
          `The ${c('gh')} login code of runner ${c(id)} expired before it was authorized. Press the button for a new code.`,
        running: (id: string) =>
          `A ${c('gh')} login already waits for authorization on runner ${c(id)}. Finish it, or cancel it with ${c(`/setup login ${id} gh cancel`)}.`,
        noneRunning: (id: string) =>
          `No ${c('gh')} login runs on runner ${c(id)}.`,
        cancelSent: (id: string) =>
          `Asked runner ${c(id)} to cancel its ${c('gh')} login.`,
        needsUpdate: (id: string) =>
          `Runner ${c(id)} runs an older version without the ${c('gh')} login. It updates once its jobs have finished; try again after that.`,
        notInstalled: (id: string) =>
          `Runner ${c(id)} has no ${c('gh')} installed. Add it with ${c('--tools gh')} when you set the runner up again.`,
        alreadyLoggedIn: (id: string) =>
          `Runner ${c(id)} is already logged in to ${c('gh')}.`,
        offline: (id: string) =>
          `Runner ${c(id)} is offline. Start the ${c('gh')} login once it is connected.`,
        continued: (id: string, jobs: string[]) =>
          `Runner ${c(id)} is logged in to ${c('gh')}. Continuing these jobs to open their pull requests:\n${jobs.join('\n')}`,
        skipped: (job: string, branch: string, url: string, state: string) =>
          `Job ${c(job)} was not continued: branch ${c(branch)} already has a pull request (${state.toLowerCase()}): ${url}`,
        checkFailed: (job: string, detail: string) =>
          `Job ${c(job)} was not continued, because its pull requests could not be checked: ${detail}`,
        continueFailed: (job: string, detail: string) =>
          `Job ${c(job)} could not be continued: ${detail}`,
        roundLost: (id: string, jobs: string[]) =>
          `The gateway restarted, so it no longer knows which jobs on runner ${c(id)} waited for this ${c('gh')} login and continues none of them. ${jobs.length ? `These recent ${c('pr')} jobs stopped without a pull request; open one on each page or continue the job:\n${jobs.join('\n')}` : `Find the jobs that stopped without a pull request with ${c('/jobs')}.`}`,
      },
      hostGh: {
        usage: `Usage: ${c('/setup runner <runner> host-gh on|off')}`,
        status: (id: string, on: boolean) =>
          `Sharing the gateway host's ${c('gh')} with runner ${c(id)}: ${on ? 'on' : 'off'}.\nWhen on, every ${c('pr')} job of this runner gets the gateway host's ${c('gh')} token as ${c('GH_TOKEN')}, which can act on every repository of that GitHub account. Other jobs never get it.`,
        changed: (id: string, on: boolean) =>
          on
            ? `Runner ${c(id)} now shares the gateway host's ${c('gh')}: its ${c('pr')} jobs get the host's token (access to the whole GitHub account).`
            : `Runner ${c(id)} no longer shares the gateway host's ${c('gh')}.`,
        on: 'On',
        off: 'Off',
      },
      removed: (id: string, n: number, cleanup: string) =>
        `Runner ${c(id)} removed; ${n} jobs cancelled. On the machine, run:\n${cleanup}`,
      offlineJobs: (id: string, n: number, minutes: number) =>
        `Runner ${c(id)} is offline; ${n} jobs paused. They are interrupted if it does not return within ${minutes} minutes.`,
      backendFailed: (id: string, errors: string) =>
        `No isolation backend works on runner ${c(id)}:\n${errors}`,
      updateFailed: (id: string, detail: string) =>
        `Runner ${c(id)} could not update itself:\n${detail}`,
      notFound: (id: string) => `There is no runner ${c(id)}.`,
      status: {
        connected: 'connected',
        offline: (since: string) => `offline since ${since}`,
        neverConnected: 'not connected yet',
        jobs: (used: number, max: number) => `${used}/${max} jobs`,
        rev: (sha: string) => `rev ${sha}`,
        version: (sha: string) => c(sha),
        lastVersion: (sha: string) => `last reported ${c(sha)}`,
        versionUnknown: 'version unknown',
        claude: (login: string, expiry?: { at: string; ended: boolean }) =>
          `Claude ${login}${expiry ? `, login ${expiry.ended ? 'expired' : 'expires'} ${expiry.at}` : ''}`,
        claudeLoggedOut: 'Claude not logged in',
        claudeAuth: (
          source: 'gateway' | 'runner',
          type: string,
          workspaceId?: string,
        ) =>
          `Claude login ${source === 'gateway' ? 'follows the gateway' : "is the runner's own"}: ${type}${workspaceId ? `, workspace ${c(workspaceId)}` : ''}`,
        claudeKeyType: {
          token: c('setup-token'),
          subscription: 'subscription',
        },
        journalMissing: (error: string) => `journal unavailable: ${error}`,
        tools: (names: string) => `tools ${names}`,
        toolLogin: (name: string, loggedIn: boolean) =>
          `${name} ${loggedIn ? 'logged in' : 'not logged in'}`,
        noTools: 'none',
        backendsMissing: (names: string) => `not usable: ${names}`,
        git: (identity: string) => `commits as ${c(identity)}`,
      },
      line: (id: string, parts: string) => `Runner ${c(id)}: ${parts}`,
      command: {
        usage: `Usage: ${c('/runner list')}, ${c('/runner show <id>')} or ${c('/runner git <id> <name> <email>')}`,
        ownerOnly: 'Only the owner can view runners.',
        gitUsage: `Usage: ${c('/runner git <id> <name> <email>')}, for example ${c('/runner git runner Example Bot <bot@example.com>')}. Without a name and email it shows the current identity.`,
        gitCurrent: (id: string, identity: string) =>
          `Runner ${c(id)} commits as ${c(identity)}. To change it: ${c(`/runner git ${id} <name> <email>`)}`,
        gitUnknown: (id: string) =>
          `Runner ${c(id)} has not reported its git identity yet; it reports it when it connects.`,
        gitChanged: (id: string, identity: string) =>
          `Runner ${c(id)} now commits as ${c(identity)}. Jobs that start from now on use it; running jobs keep their identity.`,
        gitOffline: (id: string) =>
          `Runner ${c(id)} is offline. Its git identity can be changed once it is connected.`,
        gitFailed: (id: string, detail: string) =>
          `Runner ${c(id)} could not change its git identity:\n${detail}`,
        none: `No runners are registered. Add one with ${c('/setup add runner')}.`,
        key: 'SSH public key:',
        keyHint: 'Add it to a repository’s Deploy keys with write access.',
        noKey: (id: string) =>
          `Runner ${c(id)} has not reported an SSH key yet; it reports one when it connects.`,
      },
    },
    parallel: {
      current: (limit: number, running: number) =>
        `Parallel task limit: ${limit}. Running now: ${running}.`,
      usage: `Usage: ${c('/parallel')} <1-10|default>`,
    },
    memory: {
      default: 'Background memory consolidation is on in this chat (default).',
      off: 'Background memory consolidation is off in this chat.',
      on: 'Background memory consolidation is on in this chat.',
      usage: `Usage: ${c('/memory')} [on|off], or ${c('/memory reorganize')} for the owner`,
      sections: {
        people: 'People and relationships',
        preferences: 'Preferences and agreements',
        ongoing: 'Ongoing',
        background: 'Other background',
        pending: 'To sort',
      },
      reorganize: {
        ownerOnly: 'Only the owner can reorganize memory.',
        busy: `Memory is already being reorganized. Send ${c('/memory reorganize stop')} to stop it.`,
        idle: 'No memory reorganization is running.',
        stopping:
          'Stopping memory reorganization after the current file. I will report what was done.',
        snapshotFailed:
          'Could not save the memory snapshot, so no memory was reorganized. The log has the error.',
        started: (stamp: string, files: number) =>
          `Saved memory snapshot ${c(stamp)}. Reorganizing ${files} memory ${files === 1 ? 'file' : 'files'} one at a time; I will report when it finishes. Send ${c('/memory reorganize stop')} to stop.`,
        finished: (
          stamp: string,
          done: number,
          failed: readonly string[],
          stopped: boolean,
        ) =>
          [
            `${stopped ? 'Memory reorganization stopped' : 'Memory reorganization finished'}. Snapshot: ${c(stamp)}. Reorganized: ${done}. Failed: ${failed.length}.`,
            ...failed.map((file) => `- ${c(file)}`),
          ].join('\n'),
      },
    },
    trigger: {
      always: `I now read every message in this group and reply when it helps. Use ${c('/trigger mention')} to reply only when mentioned.`,
      mention: 'I now reply here only when mentioned or replied to.',
      off: `Group messages no longer start agent tasks. Commands and scheduled deliveries still work. Use ${c('/trigger mention')} to re-enable mentions and replies.`,
      current: {
        always: 'Trigger: always (every message). Choose a mode:',
        mention: 'Trigger: mention (mentions and replies). Choose a mode:',
        off: 'Trigger: off (message triggers disabled). Choose a mode:',
      },
      groupOnly: 'Trigger modes apply to group chats only.',
      usage: `Usage: ${c('/trigger')} [always|mention|off]`,
    },
    stopIdle: 'No task is running in this chat.',
    stopNoMatch: 'No running or queued task matches the replied-to message.',
    stopped: (running: number, queued: number) =>
      `Stopped ${running} running ${running === 1 ? 'task' : 'tasks'}. Cleared ${queued} queued ${queued === 1 ? 'task' : 'tasks'}.`,
    stoppedTarget: (running: number, queued: number) =>
      `Stopped ${running} running ${running === 1 ? 'task' : 'tasks'} and cleared ${queued} queued ${queued === 1 ? 'task' : 'tasks'} for the replied-to message only.`,
    newBusy: (command: string) =>
      `This chat has pending work. Try /${command} when it finishes.`,
    incognitoOn: `Incognito on. Reply to an earlier message to bring its thread into this conversation. After ${c('/incognito off')} or ${c('/new')}, messages from this window are available by explicit reply.`,
    incognitoEnabled: 'Incognito on.',
    incognitoOff: 'Incognito off.',
    newSuccess:
      'Started a new conversation. Your next message will use a new session.',
    forgot: {
      usage: `Usage: reply to a message with ${c('/forgot')} (that message) or ${c('/forgot thread')} (it and the reply chain above it), or send ${c('/forgot session')} (since the last ${c('/new')}) or ${c('/forgot all')} (this whole chat).`,
      busy: 'A task is still running in this chat. Try /forgot when it finishes.',
      notFound: 'The replied-to message is not in this chat’s records.',
      ownOnly: 'You can delete only messages you sent.',
      fullOnly: `Deleting a whole session or chat needs the owner or the ${c('forgot')} permission.`,
      empty: 'There are no records to delete.',
      confirm: (
        scope: 'all' | 'session',
        count: number,
        range: string | undefined,
      ) =>
        [
          scope === 'session'
            ? `Delete this session’s records (since the last ${c('/new')})?`
            : 'Delete every record of this chat?',
          `Messages: ${count}`,
          ...(range ? [`Time: ${range}`] : []),
          `Also deletes their attachments, task records and ticket evidence entries, and ${scope === 'session' ? 'recomputes the chat summary without them' : 'drops the chat summary'}. Memory notes and the messages on the platform stay.`,
        ].join('\n'),
      confirmHint: (scope: 'all' | 'session') =>
        `Send ${c(`/forgot ${scope} confirm`)} to delete.`,
      cancelled: 'Cancelled. Nothing was deleted.',
      done: (counts: {
        evidence: number;
        files: number;
        messages: number;
        mirrors: number;
        quotes: number;
        tasks: number;
      }) =>
        [
          `Deleted · messages: ${counts.messages} · tasks: ${counts.tasks} · files: ${counts.files} · evidence entries: ${counts.evidence}` +
            (counts.mirrors ? ` · ticket copies: ${counts.mirrors}` : '') +
            (counts.quotes ? ` · quotes removed: ${counts.quotes}` : ''),
          'Your next message will use a new session.',
        ].join('\n'),
      failed:
        'The records could not be deleted. The gateway log has the error.',
    },
    btwUsage: `Usage: ${c('/btw')} <message>`,
    askUsage: `Usage: ${c('/ask')} <message>`,
    reviewUsage: `Usage: reply ${c('/review')} [note] to one of my replies in this chat. I read that task’s record, find the cause and propose a rule fix.`,
    reviewNoRecord:
      'No task record found for that message. Reply to one of my replies in this chat.',
    btwFresh: 'Answering in a fresh session without conversation history.',
    noPreviews: 'No open previews.',
    preview: (id: string, url: string, port: number, expires: string) =>
      `${id} · ${linkPart(url)} · port ${port} · expires ${expires}`,
    previewCloseUsage: `Usage: ${c('/preview close')} <id>`,
    previewClosed: 'Preview closed.',
    previewMissing: 'No open preview with that ID.',
    sandbox: {
      command: 'Show this chat’s sandbox, network mode and pending requests',
      title: 'Run this command with network access?',
      argv: 'Command (argv)',
      reason: 'Reason',
      domains: 'Requested domains',
      newDomains: 'Domains without standing approval',
      options: {
        once: 'This time only',
        turn: 'Allow all this turn',
        chat: 'This chat',
        all: 'All chats',
        deny: 'Deny',
      },
      reply: 'Reply directly with “yes”, “this chat”, “all chats”, or “no”.',
      approved: 'Approved for this run.',
      granted: (scope: 'chat' | 'all') =>
        `Approved for this run and saved for ${scope === 'chat' ? 'this chat' : 'all chats'}.`,
      turnGranted:
        'Approved. Network requests in the rest of this turn go through without a card.',
      grantFailed: 'Could not save the standing domain approval.',
      denied: 'Denied. You can reply to this message to explain why.',
      expired: 'Expired and denied.',
      ownerRequired: 'This option requires owner approval.',
      deniedResult:
        'The network request was denied. Do not resend the same request. Try another approach or ask in chat.',
      packages: {
        title: 'Install packages and run this command?',
        label: 'Requested packages',
        requested: (packages: string) => `Requested packages: ${packages}`,
        base: (packages: string, state: string) =>
          `Base manifest (${state}): ${packages}`,
        chat: (packages: string, state: string) =>
          `Chat manifest (${state}): ${packages}`,
        idle: (minutes: number) => `Idle timeout: ${minutes} min`,
        status: {
          unbuilt: 'not built',
          building: 'building',
          built: 'built',
          failed: 'failed',
        },
        unsupported:
          'This sandbox backend does not support package installation.',
        invalid:
          'Supply valid apt package names or pip names with an optional ==version. Use at most 20 per manager.',
        invalidManifest: 'The sandbox package manifests could not be read.',
        usage:
          'Use /sandbox remove <apt|pip> <name> or /sandbox base <add|remove> <apt|pip> <name>.',
        stale: 'This package request is no longer authorized.',
        updated: 'The package manifest was updated and its image rebuilt.',
        unchanged: 'The package manifest already matches this request.',
        approved: 'Approved. The sandbox will build the image.',
        denied: 'The package installation request was denied.',
        deniedReason: (reason: string) =>
          `The sandbox request was denied. Reason: ${reason}`,
        buildFailed: (log: string) => `The sandbox image build failed.\n${log}`,
        tool: 'Supply packages.apt or packages.pip to request package installation. In open mode they install without approval and the command can reach any public host. In other modes, omit domains for an offline command with packages, and package installation requires a standing manifest entry or approval.',
        ownerAll: 'All chats (owner only)',
        reply:
          'Reply with “yes”, “this chat”, “all chats” (owner only), or “no: reason”.',
      },
      networkMode: {
        current: (mode: SandboxNetworkMode, source: string) =>
          `Network mode: ${mode} (${source})`,
        source: {
          chat: 'this chat',
          global: 'workspace default',
          builtin: 'built-in default',
        },
        usage:
          'Use /sandbox network <strict|allowlist|auto-approve|open|default>.',
        strict: 'Network is disabled for this chat.',
        stale: 'The sandbox network mode changed. This request is stale.',
        requiredDomains: 'Supply 1–20 domains in this network mode.',
        invalidDomain:
          'Expected a hostname or a domain wildcard such as example.com or *.example.com.',
        unsupported: 'The sandbox backend does not support an egress proxy.',
        tool: 'Run one command in the chat sandbox through a guarded proxy, with a short reason.',
        description: {
          strict: 'Network is disabled for this chat.',
          allowlist:
            'Supply hostnames or wildcards such as *.example.com; ones without standing approval require a card.',
          'auto-approve':
            'Supply hostnames or wildcards such as *.example.com; ones without standing approval go to the reviewer first.',
          open: 'Domains are optional. The proxy admits any public host.',
        },
        blockedHosts: (hosts: string) =>
          `The proxy blocked access to ${hosts}.`,
      },
      disabled: 'No sandbox backend is enabled.',
      pending: 'Pending sandbox requests',
      empty: 'No pending requests in this chat.',
      standing: 'Standing egress domains',
      chatDomains: (domains: string) => `This chat: ${domains}`,
      globalDomains: (domains: string) => `All chats: ${domains}`,
      noDomains: 'none',
      removeUsage:
        'Use /sandbox remove <domain> or /sandbox remove --global <domain>.',
      removedDomain: (domain: string) =>
        `Removed standing approval for ${domain}.`,
      missingDomain: (domain: string) =>
        `No standing approval for ${domain} in that scope.`,
      deniedHosts: (hosts: string) =>
        `Proxy denied ${hosts}. Use exec.request with those domains if needed.`,
      request: (
        argv: string,
        reason: string,
        domains: string,
        requester: string,
        seconds: number,
      ) =>
        `Command (argv): ${argv}\nReason: ${reason}\nRequested domains: ${domains}\nRequested by: ${requester}\nAge: ${seconds} s`,
      backend: (id: string, capabilities: SandboxCapabilities) => {
        const { packages, persistent, fork, network, remote, cost } =
          capabilities;
        const yesNo = (value: boolean) => (value ? 'yes' : 'no');
        return [
          `Sandbox backend: ${id}`,
          `Packages: ${yesNo(packages)}`,
          `Persistent: ${yesNo(persistent)}`,
          `Fork: ${yesNo(fork)}`,
          `Network: ${network === 'proxy' ? 'per-run domain proxy' : 'none'}`,
          `Remote: ${yesNo(remote)}`,
          `Cost: ${cost ? `${cost.amount} ${cost.currency} / ${cost.unit}` : 'none'}`,
        ].join('\n');
      },
    },
    platformUnavailable: (id: string) =>
      `${id} has been unable to start for five minutes. The gateway will keep retrying.`,
    platformRecovered: (id: string) => `${id} is running again.`,
    withCause: (text: string, cause: string) => `${text} Cause: ${cause}`,
    startupHoldExpired: (minutes: number) =>
      `The gateway resumed on its own: the update launcher did not confirm startup within ${minutes} minute${minutes === 1 ? '' : 's'}. Messages and schedules run normally. Check the launcher log for the cause.`,
    delayed: (due: string) => `[Delayed schedule, originally due ${due}]`,
    scheduleScript: {
      failed: (ref: string, failures: number) =>
        `Scheduled script #${ref} failed ${failures} times in a row, so nothing was sent. I won't report each further failure and will tell you when it works again. Details are in the admin console.`,
      recovered: (ref: string, failures: number) =>
        `Scheduled script #${ref} works again after ${failures} failed run${failures === 1 ? '' : 's'}.`,
      exitCode: (code: number) => `Exit code: ${code}`,
      timeout: (seconds: number) => `Timed out after ${seconds} s`,
      error: 'The sandbox could not run it',
      stderr: 'Last lines of stderr:',
      deniedHosts: (hosts: string) =>
        `The proxy blocked ${hosts}; this network mode admits only domains with standing approval.`,
    },
    setup: {
      plan: 'Setup plan',
      nameTitle: 'Name the instance',
      nameQuestion:
        'Instance name (used in paths and credential names where applicable)',
      webhookNameQuestion:
        'Instance name (used in the webhook path and credential names)',
      askName: (suggested: string) =>
        `Enter the instance name, or reply ${c('default')} or ${c('-')} to use ${c(suggested)}.`,
      askPlatformName: (kind: string, suggested: string) =>
        `Enter the instance name. The platform ID becomes ${c(`${kind}-<name>`)}. Reply ${c('default')} or ${c('-')} to use ${c(`${kind}-${suggested}`)}.`,
      invalidPlatformId: (kind: string) =>
        `Platform IDs are ${c(`${kind}-<name>`)}, where the name uses letters, digits, ${c('_')}, ${c('.')}, or ${c('-')}.`,
      completeCancelled: (id: string) =>
        `Setup for ${id} is saved. The optional final step was cancelled.`,
      completeFailed: (id: string) =>
        `Setup for ${id} is saved. The optional final step could not complete.`,
      automatic: 'Runs automatically',
      unspecified: 'Prompt details are not declared',
      private: ' (DM)',
      hiddenInput: ' (hidden input)',
      savesAfter: (step: number, text: string) => `Step ${step}: ${text}`,
      savesConfig: 'workspace configuration after all steps and checks pass',
      saving: (details: string[]) => `Saves: ${details.join(' · ')}.`,
      stagingPlan:
        'Sign in and answer the prompts. Setup saves or activates the result after all checks pass.',
      canCancel: `Send ${c('/cancel')} at any time to cancel setup.`,
      progress: (step: number, total: number) => `(${step}/${total})`,
      stepMessage: (progress: string, text: string) => `${progress} ${text}`,
      question: (
        step: string,
        question: number,
        total: number,
        text: string,
        maximum = false,
      ) =>
        `${step} · Question ${question} of ${maximum ? 'up to ' : ''}${total}: ${text}`,
      directMessage: 'this direct message',
      origin: (name: string) => `Setup started in ${name}.`,
      idle: 'No setup is in progress.',
      cancelled: (credentials: string[]) => {
        const saved = [
          ...(credentials.length
            ? [`credentials (${credentials.join(', ')})`]
            : []),
        ];
        return saved.length
          ? `Setup cancelled. Already saved: ${saved.join(' and ')}.${credentials.length ? ' Rerun setup to overwrite credentials.' : ''}`
          : 'Setup cancelled. No credentials or configuration were saved in this run.';
      },
      replyPrivately:
        'Reply directly to the current private setup prompt to submit credentials.',
      useDirectMessage:
        'Submit setup credentials only in the bot’s direct message.',
      ownerStep: 'This setup step requires the owner.',
      setupCannotStage: 'This plugin cannot prepare these settings for saving.',
      changedOwner: 'The platform or its owner changed during setup.',
      alreadyRunning: `A guided setup is already running. Finish it or send ${c('/cancel')} in that chat.`,
      sendingPrivately:
        'I’ll send the credential prompt in a direct message. Continue there for that step.',
      reply: 'Reply directly to this message.',
      expired: 'The setup prompt expired. Rerun the command to continue.',
      disabled: (id: string) =>
        `${c(id)} signed in. It is disabled in the workspace configuration.`,
      attached: (id: string) => `${c(id)} is attached.`,
      saved: (id: string) =>
        `Setup saved for ${c(id)}, but it has not attached.`,
      checkStatus: `Check ${c('/status')} for the latest state.`,
      failed:
        'Setup could not complete. Check the workspace and rerun the command to resume.',
      invalidId: `Use an instance ID made of letters, digits, ${c('_')}, ${c('.')}, or ${c('-')}, starting with a letter, digit, or ${c('_')}.`,
      loginMissing: 'No configured agent or platform has that ID.',
      ambiguousLogin:
        'That ID matches an agent and a platform. Rename one instance before signing in.',
      loginActivationFailed:
        'The replacement could not start. The previous login was restored.',
      loginFromAnotherPlatform: `Run ${c('/setup login')} from another platform or the terminal so you can receive the result.`,
      noSteps: (login: boolean, category: string, kind: string) =>
        `No ${login ? 'login step' : 'guided setup'} is registered for ${category} ${kind}.`,
      pendingId:
        'That ID belongs to a pending setup for a different plugin kind. Use a different ID.',
      configuredId:
        'That plugin ID is already configured. Choose a different ID.',
      busy: 'Another setup is in progress. Retry once it has finished.',
      leaseExpired: 'The setup lease expired. Rerun the setup command.',
      missingCheck: (id: string) => `The plugin did not report check ${id}.`,
      changedConfig: 'The configuration changed during setup.',
      testFailed:
        'The test turn failed. Check the agent login, model access, and connectivity, then rerun setup.',
    },
  },
  'zh-TW': {
    environment: '環境檢查有問題：',
    hostPrograms: {
      doctorTitle: (program: string) => `主機程式 ${program}`,
      doctorFound: (path: string) => `位於 ${path}。`,
      doctorMissing: (required: boolean, features: readonly string[]) =>
        `PATH 找不到。${required ? '必要' : '選配'}；缺少時無法使用：${features.join('；')}。`,
      doctorHint: (program: string, url?: string) =>
        `請安裝 ${program}${url ? `（${url}）` : ''}，再重新執行 tsugimori doctor。`,
      imagesNotConverted: (refs: readonly string[]) =>
        `${refs.length === 1 ? '有 1 張圖片' : `有 ${refs.length} 張圖片`}因為主機缺 ffmpeg 而未轉換，你看不到：${refs.join('、')}。如果圖片內容重要，請說明這點，並提到 gateway 主機需要安裝 ffmpeg。`,
      imageRef: (messageId: string, index: number) =>
        `訊息 ${messageId} 的第 ${index + 1} 個附件`,
      downloadedImage: '主機缺 ffmpeg，下載的圖片未轉換給這個模型。',
      mediaFrames: '主機缺 ffmpeg，無法擷取影片影格。',
      mediaDownload: '主機缺 ffmpeg，無法下載這個媒體或片段。',
      stickerIndex: '貼圖索引需要主機的 ffmpeg，但主機缺 ffmpeg。',
      previewDefault: (program: string) =>
        `預覽改用預設圖，主機缺 ${program}。`,
      conversionNeeded: (program: string) =>
        `未傳送：這個格式必須轉換後平台才接受，但主機缺 ${program}。`,
      missing: (program: string) =>
        `主機缺 ${program}。請在 gateway 主機執行 tsugimori doctor 查看安裝指令。`,
    },
    loginExpiry: {
      subject: (kind: 'agent' | 'runner', id: string) =>
        `${kind === 'agent' ? '代理' : 'Runner'} ${c(id)}`,
      soon: (subject: string, at: string, days: number) =>
        `${subject} 的登入將於 ${at} 到期，剩 ${days} 天。`,
      expired: (subject: string, at: string) =>
        `${subject} 的登入已於 ${at} 到期。`,
      agentImpact: (runners: readonly string[], ended: boolean) =>
        `${ended ? '目前' : '到期後，'}它回覆的聊天${runners.length ? `和共用這份登入的 runner ${runners.map((id) => c(id)).join('、')} 的 job ` : ''}${ended ? '都無法運作' : '都會失效'}，要重新登入才會恢復。`,
      runnerImpact: (ended: boolean) =>
        `${ended ? '目前' : '到期後，'}這台 runner 的 job ${ended ? '無法啟動' : '會無法啟動'}，要重新登入才會恢復。`,
      action: (id: string) =>
        `按下按鈕或執行 ${c(`/setup login ${id}`)} 重新登入。`,
      button: '重新登入',
    },
    otherChatsOwnerOnly:
      '只有擁有者能讓代理程式讀取其他聊天室。請禮貌地告訴發送者，讀取其他聊天室需要擁有者提出。這個聊天室自己的紀錄仍可透過 history.search 和 history.read 查詢。',
    workspaceLayout: {
      startOnce: `這個工作區使用舊版的目錄配置。請先執行一次 ${c('tsugimori start')} 轉換工作區，再重新執行這個指令。`,
      earlierGateway:
        '這個工作區仍有舊版的閘道在執行。請先停止它，再重新啟動以轉換工作區。',
    },
    startup: (revision: string, previousStop: PreviousStop) =>
      `已啟動${revision ? `（版本 ${revision}）` : ''}。` +
      {
        clean: '上次是正常關閉。',
        first: '',
        unexpected: '上次沒有正常關閉（可能是當機或被強制結束）。',
      }[previousStop],
    bootloaderOutdated: (command: string) =>
      `啟動程式（bootloader）有更新，請重新執行安裝程式：\n${c(command)}`,
    update: {
      title: '有框架更新可用，要部署嗎？',
      ownerRequired: '只有擁有者或具備對應更新授權的代理操作者可以管理更新。',
      usage: `${c('/update')} 立即檢查更新，${c('/update auto on|off')} 開關自動更新，${c('/update interval <分鐘>')} 設定檢查間隔。`,
      intervalMinimum: (minutes: number) => `檢查間隔至少要 ${minutes} 分鐘。`,
      check: (current: string, result: CheckResult) => {
        const latest = result.latest?.slice(0, 7);
        if (result.status === 'failed')
          return `目前版本 ${current}，查詢最新版本失敗：${result.detail}`;
        if (latest === current) return `已是最新版本（${current}）。`;
        const line = `目前版本 ${current}，最新版本 ${latest ?? '未知'}。`;
        return result.status === 'busy'
          ? `${line}目前已有更新檢查或部署在進行中。`
          : line;
      },
      settings: (enabled: boolean, minutes: number) =>
        `自動更新已${enabled ? '開啟' : '關閉'}。每 ${minutes} 分鐘檢查一次更新。`,
      versions: (from: string, to: string, count: number) =>
        `目前版本 ${from} → 新版本 ${to}（${count} 筆提交）`,
      more: (count: number) => `…還有 ${count} 筆提交`,
      migrations: '包含資料庫遷移。',
      noMigrations: '資料庫沒有變更。',
      approvalEffect:
        '新版本會在背景建置並執行檢查。核准後，系統會等 gateway 閒置才切換版本，gateway 會重新啟動，約需幾秒鐘。若健康檢查沒通過，系統會自動還原資料庫並切回原版本。',
      compare: (url: string) => `在 GitHub 上比較版本：${linkPart(url)}`,
      reply: '回覆 yes 同意，no 拒絕。',
      previouslyFailed: (sha: string) => `更新 ${sha} 曾失敗，已略過。`,
      awaitingApproval: (sha: string) => `${sha} 正在等待擁有者核准。`,
      updated: (sha: string) => `已更新到 ${sha}。`,
      automaticallyUpdated: '框架已自動更新',
      markedFailed: (sha: string) =>
        `版本 ${sha} 已標記為失敗，之後檢查更新時會略過。`,
      rolledBack: (sha: string, reason: string) => `已退回 ${sha}：${reason}`,
      rollbackUnhealthy: (detail: string) => `退回後仍不健康：${detail}`,
      healthFailed: (detail: string) => `健康檢查沒通過：${detail}`,
      launcherFailed: (detail?: string) =>
        detail ? `啟動程式失敗：${detail}` : '更新失敗。',
      health: {
        revisionMismatch: (sha: string) => `gateway 的版本與 ${sha} 不符。`,
        schemaMismatch: '資料庫結構與這個版本不符。',
        timedOut: 'gateway 的健康檢查逾時。',
        gatewayError: (detail: string) => `檢查 gateway 時發生錯誤：${detail}`,
        unattached: (detail: string) => `尚未連接：${detail}`,
      },
      revisionChanged: '核准後部署的版本已變動，取消這次更新。',
      builtRevisionChanged: '部署前建置的版本已變動，取消這次更新。',
      idleTimeout: (minutes: number) =>
        `等了 ${minutes} 分鐘 gateway 都沒閒下來，這次更新取消。`,
      backupFailed: (detail: string) => `備份資料庫失敗：${detail}`,
      switchFailed: (detail: string) => `切換版本失敗：${detail}`,
      buildFailed: (step: string, detail: string) => `${step}失敗：${detail}`,
      buildSteps: {
        build: '建置',
        check: '執行檢查',
        checkout: '取出指定版本',
        clean: '清理工作目錄',
        fetch: '擷取更新',
        install: '安裝相依套件',
      },
      checkFailed: (detail: string) => `檢查更新失敗：${detail}`,
    },
    pairing: {
      success: '已完成主人配對。',
      invalid: '配對碼無效或已過期。',
      useNew: `用法：${c('/setup pair new')} <adapterId>`,
      directOnly: `請在私訊中使用 ${c('/setup pair new')}。`,
      unknown: (id: string) => `找不到平台轉接器 ${c(id)}。`,
      platformOnly: (id: string) =>
        `${c(id)} 是代理程式。只有平台轉接器可以配對。`,
      owned: (id: string) => `${c(id)} 已有主人。`,
      code: (id: string, code: string, link?: string) =>
        `請在 ${pairingCodeHours} 小時內私訊新的機器人（${c(id)}），傳送以下這一行：\n${c(`/setup pair ${code}`)}${link ? `\n${linkPart(link)}` : ''}`,
      sentPrivately: '配對碼已透過私訊傳送。',
      sentToOwner: (id: string) => `已將 ${c(id)} 的配對碼私訊給主人。`,
      ownerUnavailable: '無法私訊主人。',
      sendFailed: (id: string) =>
        `配對碼無法透過私訊送達。請在私訊中使用 ${c(`/setup pair new ${id}`)} 重試。`,
      retryWhenRunning: (id: string) =>
        `平台開始運作後，如果還沒有主人，請在私訊中使用 ${c(`/setup pair new ${id}`)} 取得配對碼。`,
    },
    ingress: {
      states: {
        unconfigured: '未設定',
        checking: '檢查中',
        ok: '正常',
        failed: '檢查失敗',
      },
      probe: '公開 Webhook 探測',
      check: '重新檢查',
      providers: '選擇入口服務。',
      askUrl: '請輸入公開的 Webhook 網域名稱。',
      invalidUrl: '請輸入有效的 DNS 網域名稱。',
      missingProvider: (id: string) => `無法使用 Webhook 入口服務 ${id}。`,
      unreachable: (error: string) => `從公開網址連不到 gateway：${error}`,
      wrongTarget: (status: number) =>
        `公開網址傳回非預期的回應（HTTP ${status}）。請檢查 tunnel 通往這個 tsugimori 的路由。`,
      suffix: '（需先設定 webhook）',
      blocked: (kind: string, state: string) =>
        `${kind} 需要可以從外部連進來的 webhook，目前 webhook ${state}。請使用 /setup add ingress 或 /ingress check。`,
      failed: (reason: string) => `檢查失敗：${reason}`,
      verify: '驗證入口端點的發布狀態與公開 Webhook 探測',
      saved: '已發布所有已設定的入口端點，公開 Webhook 探測通過。',
      configured: '入口服務已設定。',
      inactiveEndpoint: '此端點已設定，目前沒有正在發布的服務。',
      endpointFailed: (name: string, reason: string) => `${name} · ${reason}`,
      verificationFailed: '入口設定驗證失敗。',
      restored: '已還原先前的入口設定與憑證。',
      restoreFailed: '無法完整還原先前的入口設定。',
      restoreCredentialsFailed: '無法還原先前的入口憑證。',
      restorePublicationsFailed: '無法重新確認先前的入口端點已發布。',
      checked: (age: string) => `${age}檢查`,
      nextRetry: (date: string) => `下次重試時間為 ${date}。`,
      use: `請使用 ${c('/ingress')} 或 ${c('/ingress check')}。設定入口請用 ${c('/setup add ingress')}。`,
      notConfigured: `尚未設定入口，請使用 ${c('/setup add ingress')}。`,
      changed: `設定期間 Webhook 設定已變更，請重新執行 ${c('/setup add ingress')}。`,
      occupied:
        'Webhook 監聽位址已使用。請在執行中的閘道器使用 /ingress check。',
    },
    addUsage: `用法：${c('/setup add')} <agent|platform> <kind> [--id <id>]、${c('/setup add ingress')} [provider] 或 ${c('/setup add runner')} [here|remote] [--id <id>]。省略 --id 可在設定時選擇名稱。`,
    loginUsage: `用法：${c('/setup login')} <id|ingress|runner>`,
    setupUsage: `用法：${c('/setup add')}、${c('/setup login')}、${c('/setup remove')}、${c('/setup runner <runner> host-gh on|off')} 或 ${c('/setup pair new')}`,
    allowlisted: '已將此聊天室加入允許清單。',
    removedFromAllowlist: '已將此聊天室移出允許清單。',
    allowlistOn: '此聊天室在允許清單中。',
    allowlistOff: '此聊天室不在允許清單中。',
    allowlistUsage: `請使用 ${c('/allowlist')}、${c('/allowlist add')} 或 ${c('/allowlist remove')}。在子對話裡，${c('/allowlist reset')} 會讓它重新沿用父聊天的允許清單。`,
    allowlistReset: (allowed: boolean) =>
      `此子對話已重新沿用父聊天的允許清單，目前${allowed ? '在' : '不在'}允許清單中。`,
    allowlistResetUnavailable: `${c('/allowlist reset')} 只能在沿用父聊天設定的子對話裡使用。`,
    agentUnavailable: '該代理程式尚未接上。',
    noAgent: '目前沒有接上的代理程式。',
    taskFailed: (reason: string) => `無法完成此任務：${reason}`,
    taskQueued: (ahead: number) => `排隊中，前面還有 ${ahead} 個任務`,
    botNotices: {
      kinds: {
        'choice-feedback': 'bot 回報的選擇或核准結果',
        menu: 'bot 的選單',
        progress: 'bot 的進度訊息',
        'progress-status': 'bot 的進度狀態',
        'setup-notice': 'bot 的設定通知',
        'setup-result': 'bot 的設定結果',
        'setup-secret': 'bot 的設定提示',
      } satisfies Record<BotNoticeKind, string>,
      notSaved: '這則為系統訊息，內容因可能含敏感資料未保存。',
    },
    taskThinking: (elapsed: string) => `思考中… ${elapsed}`,
    taskPreparingTool: (tool: string, elapsed: string) =>
      `準備 ${tool}… ${elapsed}`,
    settingLabels: {
      provider: '供應商',
      model: '模型',
      thinking: '推理',
      serviceTier: '快速',
    },
    choices: {
      answer: (label: string) => `已選擇：${label}`,
      cancelled: '已取消選擇。',
      expired: '選擇已過期。',
      failed: '無法完成此選擇。',
      unavailable: '此選項目前無法使用。',
      values: (values: string) => `選項：${values}`,
      addKind: (category: string) =>
        `請選擇 ${c(`/setup add ${category}`)} 的插件。`,
      noPlugins: (category: string) => `沒有已安裝的 ${category} 插件。`,
      page: (page: number, total: number) => `第 ${page} 頁，共 ${total} 頁`,
      previous: '上一頁',
      next: '下一頁',
    },
    settingSources: { chat: '此聊天室', agent: 'agent 設定', default: '預設' },
    settingCurrent: (label: string, value: string, source: string) =>
      `${label}：${value}（${source}）`,
    settingSet: (label: string, value: string) => `已將${label}設為 ${value}。`,
    settingCleared: (label: string) => `已清除本聊天室的${label}覆寫。`,
    agentOverridesCleared: (labels: string) =>
      `已清除此代理程式不支援的覆寫：${labels}。`,
    modelProviders: (names: string) => `供應商選項：${names}`,
    providerModels: (id: string) => `請選擇 ${id} 的模型。`,
    providerModelDefault: '已使用供應商的預設模型。',
    modelRouteCleared: '已清除本聊天室的供應商與模型覆寫。',
    thinkingUsage: (levels: string) =>
      `用法：${c('/thinking')} <${levels}|default>`,
    thinkingUnsupported: '此代理程式不支援設定推理強度。',
    fastUsage: `用法：${c('/fast')} <on|off|default>`,
    fastUnsupported: '此代理程式不支援快速模式。',
    fastOn: '開',
    fastOff: '關',
    unset: '預設',
    compactUsage: `用法：${c('/compact')}`,
    compactUnsupported: '此代理程式不支援壓縮工作階段。',
    compactNoSession: '此聊天室目前沒有使用中的代理程式工作階段。',
    compactSkipped: '代理程式未壓縮工作階段，可能需要更多對話紀錄。',
    compactFailed: '代理程式無法壓縮工作階段。',
    compactSuccess: '已壓縮代理程式的工作階段。',
    contextUsage: `用法：${c('/context')}`,
    stopUsage: `用法：${c('/stop')}`,
    jobs: {
      started:
        '工作已在背景執行，提問或完成時會在這個聊天室喚醒你。不要等它，請現在把這次請求的其他部分做完並回覆。',
      chatLimit: (limit: number) =>
        `這個聊天室已有 ${limit} 個執行中的背景工作。請等其中一個完成，或先取消一個。`,
      totalLimit: (limit: number) =>
        `閘道已有 ${limit} 個執行中的背景工作。請等其中一個完成。`,
      timeout: (max: number) => `背景工作的逾時上限為 ${max} 毫秒。`,
      foregroundTimeout: (max: number) =>
        `前景指令的逾時上限為 ${max} 毫秒。較久的指令請使用 background: true。`,
      exclusive: 'background 與 backgroundPort 不能同時使用。',
      ticketOwnerOnly:
        '只有擁有者能在工單討論串中啟動或管理背景工作。請告訴發送者這需要擁有者處理。',
      empty: '這個聊天室沒有背景工作。',
      title: '這個聊天室的背景工作：',
      status: {
        queued: '排隊中',
        running: '執行中',
        waiting_input: '等待回覆',
        waiting_quota: '用量上限暫停',
        interrupted: '已中斷',
        done: '已完成',
        failed: '失敗',
        cancelled: '已取消',
        timed_out: '逾時',
      },
      line: (
        id: string,
        status: string,
        duration: string,
        exit: number | null,
        label: string,
      ) =>
        `${c(id)} · ${status} · ${duration}${exit === null ? '' : ` · 結束碼 ${exit}`} · ${label}`,
      progress: (label: string, elapsed: string) =>
        `⏳ 背景工作執行中 · ${elapsed} · ${label}`,
      cancelled: (id: string) => `已取消背景工作 ${c(id)}。`,
      notFound: (id: string) => `這個聊天室沒有背景工作 ${c(id)}。`,
      notRunning: (id: string) => `背景工作 ${c(id)} 不在執行中。`,
      usage: `用法：${c('/jobs')} [cancel <id>]`,
      reason: {
        runner_offline: (id: string) => `執行器 ${id} 離線`,
        runner_busy: (id: string, detail: string) =>
          `執行器 ${id} 已滿（${detail}）`,
        resources: (_id: string, detail: string) => `等待資源：${detail}`,
        agent_login: (id: string) => `等待 ${id} 的 Claude 登入`,
        updating: (id: string) => `執行器 ${id} 更新中`,
      } as Record<string, (id: string, detail: string) => string>,
      quotaUntil: (time: string) => `${time} 繼續`,
      offline: '執行器離線',
      minutes: (hours: number, minutes: number) =>
        hours ? `${hours} 小時 ${minutes} 分` : `${minutes} 分`,
      stallCommand: (command: string, running: string) =>
        `正在跑 ${command} · 已 ${running}`,
      stallQuiet: (quiet: string) => `已 ${quiet}沒有新輸出`,
      progressHeader: (
        id: string,
        title: string,
        runner: string,
        state: string,
        elapsed: string,
      ) => `工作 ${c(id)} · ${title} · ${runner} · ${state} · ${elapsed}`,
      runnerLine: (
        id: string,
        status: string,
        duration: string,
        runner: string,
        ticket: string,
        label: string,
      ) =>
        `${c(id)} · ${status} · ${duration} · ${runner}${ticket ? ` · ${ticket}` : ''} · ${label}`,
      question: (
        id: string,
        ticket: string,
        question: string,
        proposal: string,
      ) =>
        `工作 ${c(id)}${ticket ? `（${ticket}）` : ''}需要你決定：\n${proposal}\n回覆這則訊息即可回答。\n\n主 agent 的原始提問：\n${question}`,
      answered: (answer: string) => `已回答：${answer}`,
      ownerOnly: '只有擁有者能啟動與管理執行器工作。',
      noRunner: `尚未註冊執行器。請用 ${c('/setup add runner')} 新增。`,
      pickRunner: (list: string) => `有多個執行器：${list}。請指定 runner。`,
      unknownRunner: (id: string, list: string) =>
        `沒有執行器 ${c(id)}。已註冊的執行器：${list}。`,
      runnerLimit: (limit: number) =>
        `閘道已有 ${limit} 個未完成的執行器工作。請先等部分工作完成。`,
      runnerTimeout: (max: number) => `timeoutMinutes 最多為 ${max}。`,
      needsRepo:
        '除非 continue 指定先前的工作或 query 為 true，否則必須提供 repo。',
      unknownRepo: (repo: string, projects: string) =>
        `repo ${c(repo)} 不是 git URL，也不是已登記的專案。已登記的專案：${projects}。`,
      continueActive: (id: string) =>
        `工作 ${c(id)} 尚未結束，請先回答或取消它再接續。`,
      continueRunner: (id: string, runner: string) =>
        `工作 ${c(id)} 在執行器 ${c(runner)} 上執行，接續的工作也會在那裡執行。`,
      branchBusy: (id: string, label: string, branch: string) =>
        `工作 ${c(id)}（${label}）仍在這個 repo 的分支 ${c(branch)} 上進行。請等它結束、回答它或取消它，不要在同一個分支再開一個工作。`,
      badBranch: (branch: string) =>
        `${c(branch)} 不能當作工作分支，請用新的分支名稱，不要用基底分支或 main。`,
      noDiff: (id: string) => `工作 ${c(id)} 是查詢，沒有分支，因此沒有 diff。`,
      continueMissing: (id: string) =>
        `這個聊天室沒有可接續的執行器工作 ${c(id)}。`,
      ticketDiscussing: (ticket: number) =>
        `工單 #${ticket} 還在討論中。請先決定需求，或把已決定的部分拆成子工單。`,
      unknownTicket: (ticket: number) => `沒有工單 #${ticket}。`,
      ticketUnavailable: (ticket: number) =>
        `工單 #${ticket} 在這個聊天室無法使用。`,
      continueTicket: (id: string, ticket: null | number) =>
        ticket === null
          ? `工作 ${c(id)} 不屬於任何工單，接續的工作也一樣。請拿掉 ticket，或為該工單開新的工作。`
          : `工作 ${c(id)} 屬於工單 #${ticket}，接續的工作也留在這張工單。請拿掉 ticket，或為另一張工單開新的工作。`,
      notWaiting: (id: string, status: string) =>
        `工作 ${c(id)} 沒有待回答的問題（狀態 ${status}）。`,
      jobEnded: (id: string, status: string) =>
        `工作 ${c(id)} 已結束（狀態 ${status}），補充沒有送到。請用 continue: ${id} 開新工作，交給同一個 lead。`,
      supplementNeedsUpdate: (runner: string) =>
        `執行器 ${c(runner)} 需要更新，舊版收不到執行中工作的補充；它會在工作做完後更新。在那之前請等工作結束再 continue，或取消後 continue。`,
      notRunnerJob: (id: string) => `工作 ${c(id)} 不是執行器工作。`,
      runnerOffline: (id: string) => `執行器 ${c(id)} 未連線，目前無法送達。`,
      execOwnerOnly: '只有 owner 能叫我經 runner ssh 到別台。',
      execBadHost: (unsafe: boolean) =>
        unsafe
          ? 'host 不能以 - 開頭，也不能含空白。'
          : 'host 必須是 user@host 或 user@host:port。',
      execBusy: (runner: string, limit: number) =>
        `執行器 ${c(runner)} 已經在跑 ${limit} 個直接執行的指令，等其中一個跑完再試。`,
      execNeedsUpdate: (runner: string) =>
        `執行器 ${c(runner)} 的版本較舊，還不能直接執行指令；它會在工作做完後更新，之後再試。`,
      execFailed: (detail: string) => `指令無法在執行器上執行：\n${detail}`,
      execCut: (kept: number, total: number) =>
        `[已截斷：只留前 ${kept} 位元組，共 ${total} 位元組]`,
      prNotLoggedIn: (tool: 'gh' | 'glab', runner: string) =>
        `執行器 ${c(runner)} 上的 ${c(tool)} 未登入，這個工作會停在推送分支，不會開 ${tool === 'gh' ? 'pull request' : 'merge request'}。`,
      ghRoundNote: (runner: string) =>
        `執行器 ${c(runner)} 上的 ${c('gh')} 未登入，所以沒有開 pull request。owner 已在私訊收到 ${c('gh')} 登入代碼；授權後 gateway 會接續這個工作開 pull request 並私訊 owner。不要請 owner 自己開，也不要請他改交付模式。`,
      prGhLogin: (runner: string) =>
        `執行器 ${c(runner)} 上的 ${c('gh')} 未登入。owner 會在私訊收到 ${c('gh')} 登入代碼（每台執行器一次只有一個登入）。這個工作會先停在推送分支；owner 授權後，gateway 會接續它開 pull request，不用請 owner 自己開。`,
      reviewFindingsOpen: (ticket: number, findings: string[]) =>
        `工單 #${ticket} 的需求審查有項目還沒處理，處理完之前不能派出會改程式的工作：寫一版需求並在 handles 列出處理的項目，或用 ticket.decide 記一句為什麼不改並帶 handles。唯讀查詢不受影響。還沒處理的項目：\n${findings.map((line) => `- ${line}`).join('\n')}`,
      escalateNoDirection:
        'no_direction 不用 job.escalate 轉送，因為工作會停下來等。先用 job.reply 請 lead 照你的建議做，再用 ticket.ask（類別 no_direction）問擁有者，答案不同再改。',
      escalated: '問題已送給擁有者，對方的回覆會直接轉給工作。',
      noEscalationTarget: '無法發出問題：這個聊天室目前無法接收訊息。',
      ownerAdds: (text: string) => `擁有者補充：${text}`,
      replyFailed: (detail: string) => `回覆無法送達工作：${detail}`,
    },
    runners: {
      plan: '步驟：1. 命名 2. 執行位置 3. 映像中的 gh 與 glab 4. 提交用的 git 身分 5. 配對碼私訊給你 6. 在該機器執行指令 7.（若選 gh）配對完成後可選擇登入 gh，可跳過',
      name: (suggested: string) =>
        `執行器 ID：${c(suggested)}。若要其他 ID，請用 ${c('/setup add runner --id <id>')}。`,
      replacesStuck: (id: string) =>
        `將取代尚未完成配對的 ${c(id)}，它的舊 token 會失效。`,
      reusesStuck: (id: string) => `將沿用尚未完成配對的 ${c(id)}。`,
      usage: `用法：${c('/setup add runner')} [here|remote] [--id <id>] [--tools none|gh|glab|gh,glab] [--git machine|<名稱> <email>]`,
      gitStep:
        '執行器要用哪個 git 身分提交？這是執行器自己的身分；每個專案的提交身分設定決定要不要把機器的全域 git 身分加為共同作者，或改用它。',
      gitHere: (identity: string) =>
        `這台主機的全域 git 身分是 ${c(identity)}。`,
      gitHereMissing: '這台主機沒有設定全域 git 身分，請輸入要用的身分。',
      gitRemote: '按鈕會用該機器的全域 git 身分，由安裝指令在那台機器上讀取。',
      gitMachineLabel: '該機器的 git 身分',
      gitTyped: (command: string) => `要用其他身分：${c(command)}`,
      codeNotSent: (id: string) =>
        `執行器 ${c(id)} 的配對碼無法透過私訊送達。請先私訊我，再執行一次 ${c(`/setup add runner remote --id ${id}`)}。`,
      noListener: '這台主機上的 webhook 監聽沒有在執行。',
      localExists: (id: string) =>
        `執行器 ${c(id)} 已在這台主機上執行，保留不變。`,
      unknown: (id: string, list: string) =>
        `沒有執行器 ${c(id)}。已註冊的執行器：${list}。`,
      removalPlan: (id: string, jobs: string[]) =>
        [
          `移除執行器 ${c(id)}：`,
          '- 撤銷它的 token 並關閉連線',
          jobs.length
            ? `- 取消 ${jobs.length} 個未完成的工作，並各自喚醒其聊天室：${jobs.join('、')}`
            : '- 沒有需要取消的未完成工作',
          '- 保留工作紀錄',
        ].join('\n'),
      removeUsage: `用法：${c('/setup remove runner <id>')}`,
      where: `執行器要在哪裡執行？本機（${c('here')}）或其他機器（${c('remote')}）。`,
      thisHost: '本機',
      anotherMachine: '其他機器',
      tools: `要在執行器映像安裝 GitHub CLI（${c('gh')}）與 GitLab CLI（${c('glab')}）嗎？主導代理用它們開 pull request 或 merge request。配對完成後我會私訊問你要不要現在登入 ${c('gh')}，之後也可用 ${c('/setup login <runner> gh')} 登入；${c('glab')} 的登入資訊放在 ${c('runner.share')} 或 ${c('runner.env')}。`,
      noTools: '都不裝',
      bothTools: 'gh + glab',
      code: (url: string, code: string, tools: string, git?: GitIdentity) =>
        `請在 24 小時內於該機器執行：\n${c(`${installCommand} -s -- --runner ${url} ${code} --runner-tools ${tools}${gitFlags(git, 'runner-git')}`)}\n已安裝 Tsugimori 的機器則執行：\n${c(`tsugimori runner connect ${url} ${code} --tools ${tools}${gitFlags(git, 'git')}`)}`,
      codeSent: (id: string) => `執行器 ${c(id)} 的配對碼已私訊給你。`,
      localStarted: (id: string) =>
        `正在本機設定執行器 ${c(id)}，連線後會在這裡通知。`,
      localFailed: (id: string, detail: string) =>
        `無法在本機設定執行器 ${c(id)}：\n${detail}`,
      connected: (
        id: string,
        backend: string,
        agents: string,
        max: number,
        key: string,
      ) =>
        `執行器 ${c(id)} 已連線：${backend}、${agents}、最多 ${max} 個工作。請把這把 SSH 金鑰加為有寫入權限的 deploy key：\n${c(key)}\n主導代理用這把金鑰推送。交付模式 ${c('pr')} 還需要執行器上登入 ${c('gh')}（${c(`/setup login ${id} gh`)}），或有 ${c('glab')} 或 token，才能開 pull request 或 merge request；${c('direct')} 需要基底分支接受這把金鑰的推送。`,
      needsIngress: `遠端執行器需要公開的 webhook 端點，請先用 ${c('/setup add ingress')} 設定 ingress。`,
      loginPrompt: (id: string, url: string, code: string) =>
        `執行器 ${c(id)} 需要登入 Claude。請開啟 ${linkPart(url)}${code ? ` 並輸入 ${c(code)}` : ''}，再回覆這則訊息貼上授權碼。`,
      loginSecretPrompt: (id: string, method: string) =>
        `執行器 ${c(id)} 需要 Claude ${method}。請回覆這則訊息貼上，回覆不會留在紀錄中。`,
      loginKeyPrompt: (id: string) =>
        `執行器 ${c(id)} 需要 Anthropic API 金鑰（${c('sk-ant-')} 開頭）。請回覆這則訊息貼上，回覆不會留在紀錄中。若 key 是整個組織範圍，會再請你輸入 workspace ID（${c('wrkspc_…')}），可隨時取消。`,
      loginWorkspacePrompt: (id: string) =>
        `執行器 ${c(id)} 的 API 金鑰是整個組織範圍。請回覆這則訊息貼上要使用的 workspace ID（${c('wrkspc_')} 開頭），或回覆 ${c('cancel')} 取消。`,
      loginWorkspaceNotFound: (id: string) =>
        `執行器 ${c(id)} 的 API 金鑰無法存取該 workspace，請確認 workspace ID 後回覆這則訊息重新貼上，或回覆 ${c('cancel')} 取消。`,
      loginKeyInvalid: (id: string) =>
        `執行器 ${c(id)} 無法登入 Claude：這不是 Anthropic API 金鑰（應為 ${c('sk-ant-')} 開頭）。`,
      loginKeyRejected: (id: string) =>
        `執行器 ${c(id)} 無法登入 Claude：Claude 拒絕了 API 金鑰，未儲存任何內容。`,
      loginKeyForbidden: (id: string, detail: string) =>
        `執行器 ${c(id)} 無法登入 Claude：這把 key 沒有呼叫 Claude 的權限，請確認角色或範圍。未儲存任何內容。\nAPI 錯誤：${detail}`,
      loginKeyUnverified: (id: string, status: string, detail: string) =>
        `執行器 ${c(id)} 暫時無法驗證 key，請稍後再試。未儲存任何內容。（狀態：${status}）\nAPI 錯誤：${detail}`,
      loginCancelled: (id: string) =>
        `已取消執行器 ${c(id)} 的 Claude 登入，未儲存任何內容。`,
      loginModelNotFound: (id: string, model: string) =>
        `執行器 ${c(id)} 無法驗證 API 金鑰：API 不認得模型 ID ${c(model)}。請確認執行器的 ${c('agent.model')} 設定；問題不在 key 或 workspace。未儲存任何內容。`,
      loginDone: (id: string, account: string) =>
        `執行器 ${c(id)} 已以 ${account} 登入 Claude。`,
      loginFailed: (id: string, detail: string) =>
        `執行器 ${c(id)} 無法登入 Claude：${detail}`,
      loginUsage: `用法：Claude 用 ${c('/setup login <runner>')} [login|token|api-key]，改回跟著 gateway 的 Claude 登入用 ${c('/setup login <runner> gateway')}（限本機執行器）；GitHub CLI 用 ${c('/setup login <runner> gh')}，取消用 ${c('/setup login <runner> gh cancel')}`,
      loginShared: (id: string) =>
        `執行器 ${c(id)} 在這台主機上，跟著 gateway 的 Claude 登入，所以不另外做瀏覽器登入。要讓它用自己的登入，請用 ${c(`/setup login ${id} api-key`)} 或 ${c(`/setup login ${id} token`)}；要換 gateway 的登入，請用 ${c('/setup login <agent>')}。`,
      loginGatewayRemote: (id: string) =>
        `執行器 ${c(id)} 在另一台機器上，不能跟著 gateway 的 Claude 登入，會繼續用自己的登入。要更換請用 ${c(`/setup login ${id}`)}。`,
      loginFollowsGateway: (id: string) =>
        `執行器 ${c(id)} 已改回跟著 gateway 的 Claude 登入，它自己的登入已移除。之後的新工作會用 gateway 的登入。`,
      loginStarted: (id: string) =>
        `已請執行器 ${c(id)} 開始 Claude 登入，連結會私訊給你。`,
      gh: {
        started: (id: string) =>
          `已請執行器 ${c(id)} 開始 ${c('gh')} 登入，代碼會私訊給你。`,
        prompt: (id: string, url: string, code: string, minutes: number) =>
          `執行器 ${c(id)} 需要登入 GitHub CLI（${c('gh')}）。\n1. 開啟 ${url}\n2. 輸入代碼 ${c(code)}\n3. 按 Authorize\n代碼 ${minutes} 分鐘內有效。因為這次登入而停在推送分支的工作，登入成功後會接著開 pull request。`,
        cancelButton: '取消',
        regenerateButton: '重新產生代碼',
        offer: (id: string) =>
          `執行器 ${c(id)} 有 ${c('gh')} 但尚未登入，要現在登入嗎？交付模式 ${c('pr')} 需要它才能開 pull request。`,
        loginButton: '登入',
        skipButton: '跳過',
        offerSkipped: (id: string) =>
          `已跳過。之後可用 ${c(`/setup login ${id} gh`)} 讓執行器 ${c(id)} 登入 ${c('gh')}。`,
        done: (id: string) => `執行器 ${c(id)} 已登入 ${c('gh')}。`,
        failed: (id: string, detail: string) =>
          `執行器 ${c(id)} 無法登入 ${c('gh')}：${detail}`,
        cancelled: (id: string) =>
          `已依你的 ${c(`/setup login ${id} gh cancel`)} 取消執行器 ${c(id)} 的 ${c('gh')} 登入。之後要登入：${c(`/setup login ${id} gh`)}`,
        expired: (id: string) =>
          `執行器 ${c(id)} 的 ${c('gh')} 登入代碼在授權前已失效。按下按鈕可重新產生代碼。`,
        running: (id: string) =>
          `執行器 ${c(id)} 上已有一個 ${c('gh')} 登入在等授權。請先完成，或用 ${c(`/setup login ${id} gh cancel`)} 取消。`,
        noneRunning: (id: string) =>
          `執行器 ${c(id)} 上沒有進行中的 ${c('gh')} 登入。`,
        cancelSent: (id: string) =>
          `已請執行器 ${c(id)} 取消 ${c('gh')} 登入。`,
        needsUpdate: (id: string) =>
          `執行器 ${c(id)} 的版本較舊，還不能登入 ${c('gh')}。它會在工作結束後自動更新，之後再試一次。`,
        notInstalled: (id: string) =>
          `執行器 ${c(id)} 沒有安裝 ${c('gh')}。重新設定執行器時加上 ${c('--tools gh')}。`,
        alreadyLoggedIn: (id: string) => `執行器 ${c(id)} 已登入 ${c('gh')}。`,
        offline: (id: string) =>
          `執行器 ${c(id)} 離線中，等它連線後再開始 ${c('gh')} 登入。`,
        continued: (id: string, jobs: string[]) =>
          `執行器 ${c(id)} 已登入 ${c('gh')}，接續以下工作開 pull request：\n${jobs.join('\n')}`,
        skipped: (job: string, branch: string, url: string, state: string) =>
          `未接續工作 ${c(job)}：分支 ${c(branch)} 已有 pull request（${state.toLowerCase()}）：${url}`,
        checkFailed: (job: string, detail: string) =>
          `未接續工作 ${c(job)}，因為無法查它的 pull request：${detail}`,
        continueFailed: (job: string, detail: string) =>
          `無法接續工作 ${c(job)}：${detail}`,
        roundLost: (id: string, jobs: string[]) =>
          `gateway 重啟過，已不知道執行器 ${c(id)} 上哪些工作在等這次 ${c('gh')} 登入，所以不會自動接續。${jobs.length ? `以下是最近停在推送分支、沒開 pull request 的 ${c('pr')} 工作，可在各自的頁面開，或接續該工作：\n${jobs.join('\n')}` : `請用 ${c('/jobs')} 找停在推送分支、沒開 pull request 的工作。`}`,
      },
      hostGh: {
        usage: `用法：${c('/setup runner <runner> host-gh on|off')}`,
        status: (id: string, on: boolean) =>
          `執行器 ${c(id)} 共用 gateway host 的 ${c('gh')}：${on ? '開' : '關'}。\n打開後，這台執行器每個 ${c('pr')} 交付的工作都會以 ${c('GH_TOKEN')} 帶 gateway host 的 ${c('gh')} token，可操作該 GitHub 帳號下所有 repo。其他工作一律不帶。`,
        changed: (id: string, on: boolean) =>
          on
            ? `執行器 ${c(id)} 已共用 gateway host 的 ${c('gh')}：它的 ${c('pr')} 工作會帶 host 的 token（整個 GitHub 帳號的權限）。`
            : `執行器 ${c(id)} 已不再共用 gateway host 的 ${c('gh')}。`,
        on: '開',
        off: '關',
      },
      removed: (id: string, n: number, cleanup: string) =>
        `已移除執行器 ${c(id)}，取消 ${n} 個工作。請在該機器執行：\n${cleanup}`,
      offlineJobs: (id: string, n: number, minutes: number) =>
        `執行器 ${c(id)} 離線，${n} 個工作暫停；若 ${minutes} 分鐘內未恢復將中斷。`,
      backendFailed: (id: string, errors: string) =>
        `執行器 ${c(id)} 沒有可用的隔離環境：\n${errors}`,
      updateFailed: (id: string, detail: string) =>
        `執行器 ${c(id)} 無法自我更新：\n${detail}`,
      notFound: (id: string) => `沒有執行器 ${c(id)}。`,
      status: {
        connected: '已連線',
        offline: (since: string) => `自 ${since} 離線`,
        neverConnected: '尚未連線',
        jobs: (used: number, max: number) => `${used}/${max} 個工作`,
        rev: (sha: string) => `版本 ${sha}`,
        version: (sha: string) => c(sha),
        lastVersion: (sha: string) => `最後回報 ${c(sha)}`,
        versionUnknown: '版本未知',
        claude: (login: string, expiry?: { at: string; ended: boolean }) =>
          `Claude ${login}${expiry ? `，登入${expiry.ended ? '已於' : '將於'} ${expiry.at} 到期` : ''}`,
        claudeLoggedOut: 'Claude 未登入',
        claudeAuth: (
          source: 'gateway' | 'runner',
          type: string,
          workspaceId?: string,
        ) =>
          `Claude 登入${source === 'gateway' ? '跟著 gateway' : '用執行器自己的'}：${type}${workspaceId ? `，workspace ${c(workspaceId)}` : ''}`,
        claudeKeyType: {
          token: c('setup-token'),
          subscription: '訂閱',
        },
        journalMissing: (error: string) => `journal 無法使用：${error}`,
        tools: (names: string) => `工具 ${names}`,
        toolLogin: (name: string, loggedIn: boolean) =>
          `${name} ${loggedIn ? '已登入' : '未登入'}`,
        noTools: '無',
        backendsMissing: (names: string) => `無法使用：${names}`,
        git: (identity: string) => `提交身分 ${c(identity)}`,
      },
      line: (id: string, parts: string) => `執行器 ${c(id)}：${parts}`,
      command: {
        usage: `用法：${c('/runner list')}、${c('/runner show <id>')} 或 ${c('/runner git <id> <名稱> <email>')}`,
        ownerOnly: '只有擁有者能查看執行器。',
        gitUsage: `用法：${c('/runner git <id> <名稱> <email>')}，例如 ${c('/runner git runner Example Bot <bot@example.com>')}。不帶名稱和 email 時顯示目前的身分。`,
        gitCurrent: (id: string, identity: string) =>
          `執行器 ${c(id)} 以 ${c(identity)} 提交。要更改：${c(`/runner git ${id} <名稱> <email>`)}`,
        gitUnknown: (id: string) =>
          `執行器 ${c(id)} 尚未回報 git 身分；連線時會回報。`,
        gitChanged: (id: string, identity: string) =>
          `執行器 ${c(id)} 之後以 ${c(identity)} 提交。之後開始的工作會用這個身分；執行中的工作維持原本的身分。`,
        gitOffline: (id: string) =>
          `執行器 ${c(id)} 離線中，連線後才能更改 git 身分。`,
        gitFailed: (id: string, detail: string) =>
          `執行器 ${c(id)} 無法更改 git 身分：\n${detail}`,
        none: `尚未註冊任何執行器。請用 ${c('/setup add runner')} 新增。`,
        key: 'SSH 公鑰：',
        keyHint: '請把它加到儲存庫的 Deploy keys，並允許寫入。',
        noKey: (id: string) =>
          `執行器 ${c(id)} 尚未回報 SSH 金鑰；連線時會回報。`,
      },
    },
    parallel: {
      current: (limit: number, running: number) =>
        `同時執行任務上限：${limit}。目前執行中：${running} 個。`,
      usage: `用法：${c('/parallel')} <1-10|default>`,
    },
    memory: {
      default: '這個對話的背景記憶整理為開啟（預設）。',
      off: '這個對話的背景記憶整理已關閉。',
      on: '這個對話的背景記憶整理已開啟。',
      usage: `用法：${c('/memory')} [on|off]，owner 可用 ${c('/memory reorganize')}`,
      sections: {
        people: '人物與關係',
        preferences: '偏好與約定',
        ongoing: '進行中的事',
        background: '其他背景',
        pending: '待整理',
      },
      reorganize: {
        ownerOnly: '只有 owner 可以重整記憶。',
        busy: `記憶重整正在進行。傳 ${c('/memory reorganize stop')} 可停止。`,
        idle: '目前沒有進行中的記憶重整。',
        stopping: '目前這份整理完就停止記憶重整，之後回報完成了哪些。',
        snapshotFailed:
          '無法儲存記憶快照，所以沒有重整任何記憶。錯誤已記在 log。',
        started: (stamp: string, files: number) =>
          `已儲存記憶快照 ${c(stamp)}。接著逐份重整 ${files} 份記憶，完成後回報。傳 ${c('/memory reorganize stop')} 可停止。`,
        finished: (
          stamp: string,
          done: number,
          failed: readonly string[],
          stopped: boolean,
        ) =>
          [
            `${stopped ? '記憶重整已停止' : '記憶重整完成'}。快照：${c(stamp)}。已重整：${done} 份。失敗：${failed.length} 份。`,
            ...failed.map((file) => `- ${c(file)}`),
          ].join('\n'),
      },
    },
    trigger: {
      always: `之後我會看這個群組的每則訊息，需要時回應。用 ${c('/trigger mention')} 可改回只在被提及時回應。`,
      mention: '之後我只在被提及或被回覆時回應。',
      off: `群組訊息不再觸發代理程式任務。指令與排程傳送仍可使用。用 ${c('/trigger mention')} 可恢復提及與回覆觸發。`,
      current: {
        always: '觸發：always（每則訊息）。選擇模式：',
        mention: '觸發：mention（提及與回覆）。選擇模式：',
        off: '觸發：off（停用訊息觸發）。選擇模式：',
      },
      groupOnly: '觸發模式只適用於群組。',
      usage: `用法：${c('/trigger')} [always|mention|off]`,
    },
    stopIdle: '此聊天室目前沒有執行中的任務。',
    stopNoMatch: '找不到與這則回覆目標訊息相符的執行中或排隊任務。',
    stopped: (running: number, queued: number) =>
      `已停止 ${running} 個執行中的任務，並清除佇列中的 ${queued} 個任務。`,
    stoppedTarget: (running: number, queued: number) =>
      `僅針對回覆的訊息停止 ${running} 個執行中的任務，並清除 ${queued} 個排隊任務。`,
    newBusy: (command: string) =>
      `此聊天室還有任務未完成，請等任務結束後再使用 /${command}。`,
    incognitoOn: `無痕模式已開啟。回覆先前的訊息，即可將該回覆串帶入這次對話。使用 ${c('/incognito off')} 或 ${c('/new')} 後，仍可透過明確回覆帶入這段無痕對話中的訊息。`,
    incognitoEnabled: '無痕模式已開啟。',
    incognitoOff: '無痕模式已關閉。',
    newSuccess: '已開始新對話，下一則訊息會用新的 session。',
    forgot: {
      usage: `用法：回覆訊息並傳送 ${c('/forgot')}（刪除該訊息）或 ${c('/forgot thread')}（連同其上方的整條回覆串），或傳送 ${c('/forgot session')}（上次 ${c('/new')} 之後）或 ${c('/forgot all')}（整個聊天室）。`,
      busy: '此聊天室還有任務在執行，請等任務結束後再使用 /forgot。',
      notFound: '這個聊天室的紀錄中找不到被回覆的訊息。',
      ownOnly: '你只能刪除自己傳送的訊息。',
      fullOnly: `刪除整個工作階段或聊天室需要擁有者或 ${c('forgot')} 權限。`,
      empty: '沒有可刪除的紀錄。',
      confirm: (
        scope: 'all' | 'session',
        count: number,
        range: string | undefined,
      ) =>
        [
          scope === 'session'
            ? `要刪除這個工作階段的紀錄嗎？（上次 ${c('/new')} 之後）`
            : '要刪除這個聊天室的所有紀錄嗎？',
          `訊息：${count} 則`,
          ...(range ? [`時間：${range}`] : []),
          `也會刪除這些訊息的附件、任務紀錄和工單證據項目，並${scope === 'session' ? '在不含這些訊息的情況下重新計算聊天摘要' : '刪除聊天摘要'}。記憶筆記和平台上的訊息會保留。`,
        ].join('\n'),
      confirmHint: (scope: 'all' | 'session') =>
        `傳送 ${c(`/forgot ${scope} confirm`)} 以刪除。`,
      cancelled: '已取消，沒有刪除任何紀錄。',
      done: (counts: {
        evidence: number;
        files: number;
        messages: number;
        mirrors: number;
        quotes: number;
        tasks: number;
      }) =>
        [
          `已刪除 · 訊息：${counts.messages} · 任務：${counts.tasks} · 檔案：${counts.files} · 證據項目：${counts.evidence}` +
            (counts.mirrors ? ` · 工單副本：${counts.mirrors}` : '') +
            (counts.quotes ? ` · 移除引用：${counts.quotes}` : ''),
          '下一則訊息會用新的 session。',
        ].join('\n'),
      failed: '無法刪除紀錄，錯誤已記錄在閘道日誌中。',
    },
    btwUsage: `用法：${c('/btw')} <訊息>`,
    askUsage: `用法：${c('/ask')} <訊息>`,
    reviewUsage: `用法：以 ${c('/review')} [備註] 回覆我在此聊天室的某則回覆。我會讀取該任務的紀錄，找出原因並提出規則修正。`,
    reviewNoRecord: '找不到這則訊息的任務紀錄。請回覆我在此聊天室的某則回覆。',
    btwFresh: '將在不含對話紀錄的新工作階段回答。',
    noPreviews: '目前沒有開啟的預覽。',
    preview: (id: string, url: string, port: number, expires: string) =>
      `${id} · ${linkPart(url)} · 連接埠 ${port} · 到期時間 ${expires}`,
    previewCloseUsage: `用法：${c('/preview close')} <id>`,
    previewClosed: '已關閉預覽。',
    previewMissing: '找不到此識別碼對應的開啟中預覽。',
    sandbox: {
      command: '查看此聊天室的沙箱、網路模式與待核准的請求',
      title: '要用網路執行這個指令嗎？',
      argv: '指令（argv）',
      reason: '原因',
      domains: '請求的網域',
      newDomains: '尚未取得長期核准的網域',
      options: {
        once: '這次就好',
        turn: '這一輪都允許',
        chat: '此聊天室',
        all: '所有聊天室',
        deny: '拒絕',
      },
      reply: '請直接回覆「yes」、「此聊天室」、「所有聊天室」或「no」。',
      approved: '已核准這次執行。',
      granted: (scope: 'chat' | 'all') =>
        `已核准這次執行，並為${scope === 'chat' ? '此聊天室' : '所有聊天室'}儲存網域。`,
      turnGranted: '已核准，這一輪接下來的連外請求都直接放行，不再跳卡。',
      grantFailed: '無法儲存長期網域核准。',
      denied: '已拒絕。可以回覆這則訊息說明原因。',
      expired: '已逾時，視同拒絕。',
      ownerRequired: '這個選項需要擁有者核准。',
      deniedResult:
        '網路執行請求已遭拒絕。請勿重送相同的請求，請改用其他方法，或在聊天室詢問。',
      packages: {
        title: '要安裝套件並執行這個指令嗎？',
        label: '請求的套件',
        requested: (packages: string) => `請求的套件：${packages}`,
        base: (packages: string, state: string) =>
          `基礎套件清單（${state}）：${packages}`,
        chat: (packages: string, state: string) =>
          `聊天室套件清單（${state}）：${packages}`,
        idle: (minutes: number) => `閒置逾時：${minutes} 分鐘`,
        status: {
          unbuilt: '尚未建置',
          building: '建置中',
          built: '已建置',
          failed: '建置失敗',
        },
        unsupported: '此沙箱後端不支援安裝套件。',
        invalid:
          '請提供有效的 apt 套件名稱，或可附加 ==版本 的 pip 名稱。每種套件管理工具最多 20 個。',
        invalidManifest: '無法讀取沙箱套件清單。',
        usage:
          '請使用 /sandbox remove <apt|pip> <名稱> 或 /sandbox base <add|remove> <apt|pip> <名稱>。',
        stale: '此套件請求已失去授權。',
        updated: '已更新套件清單並重新建置映像檔。',
        unchanged: '套件清單已符合此請求。',
        approved: '已核准。沙箱將建置映像檔。',
        denied: '套件安裝請求遭拒絕。',
        deniedReason: (reason: string) => `沙箱請求遭拒絕。原因：${reason}`,
        buildFailed: (log: string) => `沙箱映像檔建置失敗。\n${log}`,
        tool: '使用 packages.apt 或 packages.pip 請求安裝套件。open 模式中套件不需核准即可安裝，指令也能連線至任何公開主機。其他模式中，若指令本身不需網路，請省略 domains，套件必須已列在清單中或獲得核准。',
        ownerAll: '所有聊天室（僅限擁有者）',
        reply:
          '請回覆「yes」、「此聊天室」、「所有聊天室」（僅限擁有者）或「拒絕：原因」。',
      },
      networkMode: {
        current: (mode: SandboxNetworkMode, source: string) =>
          `網路模式：${mode}（${source}）`,
        source: {
          chat: '此聊天室',
          global: '工作區預設',
          builtin: '內建預設',
        },
        usage:
          '請使用 /sandbox network <strict|allowlist|auto-approve|open|default>。',
        strict: '此聊天室已停用網路。',
        stale: '沙箱網路模式已變更，此請求已失效。',
        requiredDomains: '此網路模式需要提供 1 至 20 個網域。',
        invalidDomain:
          '請提供主機名稱或萬用字元網域，例如 example.com 或 *.example.com。',
        unsupported: '此沙箱後端不支援網路代理伺服器。',
        tool: '透過受管控的代理伺服器在聊天室沙箱中執行一個指令，並附上簡短原因。',
        description: {
          strict: '此聊天室已停用網路。',
          allowlist:
            '請提供主機名稱或萬用字元網域，例如 *.example.com；未獲長期核准的網域需要透過卡片核准。',
          'auto-approve':
            '請提供主機名稱或萬用字元網域，例如 *.example.com；未獲長期核准的網域會先交由模型審核。',
          open: '可省略網域。代理伺服器允許連線至任何公開主機。',
        },
        blockedHosts: (hosts: string) => `代理伺服器已封鎖對 ${hosts} 的連線。`,
      },
      disabled: '目前沒有啟用的沙箱後端。',
      pending: '等待核准的沙箱請求',
      empty: '此聊天室沒有待核准的請求。',
      standing: '長期核准的網域',
      chatDomains: (domains: string) => `此聊天室：${domains}`,
      globalDomains: (domains: string) => `所有聊天室：${domains}`,
      noDomains: '無',
      removeUsage:
        '請使用 /sandbox remove <網域> 或 /sandbox remove --global <網域>。',
      removedDomain: (domain: string) => `已移除 ${domain} 的長期核准。`,
      missingDomain: (domain: string) => `這個範圍沒有 ${domain} 的長期核准。`,
      deniedHosts: (hosts: string) =>
        `代理伺服器已拒絕 ${hosts}。如有需要，請在 exec.request 中加入這些網域。`,
      request: (
        argv: string,
        reason: string,
        domains: string,
        requester: string,
        seconds: number,
      ) =>
        `指令（argv）：${argv}\n原因：${reason}\n請求的網域：${domains}\n請求者：${requester}\n已等待：${seconds} 秒`,
      backend: (id: string, capabilities: SandboxCapabilities) => {
        const { packages, persistent, fork, network, remote, cost } =
          capabilities;
        const yesNo = (value: boolean) => (value ? '是' : '否');
        return [
          `沙箱後端：${id}`,
          `支援套件：${yesNo(packages)}`,
          `保留環境：${yesNo(persistent)}`,
          `可複製環境：${yesNo(fork)}`,
          `網路：${network === 'proxy' ? '每次執行的網域代理伺服器' : '無'}`,
          `遠端後端：${yesNo(remote)}`,
          `費用：${cost ? `${cost.amount} ${cost.currency} / ${cost.unit}` : '無'}`,
        ].join('\n');
      },
    },
    platformUnavailable: (id: string) =>
      `${id} 已有五分鐘無法啟動，閘道器將繼續重試。`,
    platformRecovered: (id: string) => `${id} 已恢復運作。`,
    withCause: (text: string, cause: string) => `${text}原因：${cause}`,
    startupHoldExpired: (minutes: number) =>
      `閘道器已自行恢復運作：更新啟動器在 ${minutes} 分鐘內沒有確認啟動完成。訊息與排程會照常處理。請查看啟動器日誌找出原因。`,
    delayed: (due: string) => `［排程延遲，原定時間 ${due}］`,
    scheduleScript: {
      failed: (ref: string, failures: number) =>
        `排程腳本 #${ref} 已連續失敗 ${failures} 次，這幾次都沒有發出訊息。之後連續失敗不再個別通知，恢復時會再通知；詳情見管理後台。`,
      recovered: (ref: string, failures: number) =>
        `排程腳本 #${ref} 已恢復正常（先前連續失敗 ${failures} 次）。`,
      exitCode: (code: number) => `結束碼：${code}`,
      timeout: (seconds: number) => `逾時（${seconds} 秒）`,
      error: '沙箱無法執行這支腳本',
      stderr: 'stderr 最後幾行：',
      deniedHosts: (hosts: string) =>
        `代理伺服器擋下了 ${hosts}；目前的網路模式只允許已常駐核准的網域。`,
    },
    setup: {
      plan: '設定流程',
      nameTitle: '命名實例',
      nameQuestion: '實例名稱（用於相關路徑和憑證名稱）',
      webhookNameQuestion: '實例名稱（用於 Webhook 路徑和憑證名稱）',
      askName: (suggested: string) =>
        `請輸入實例名稱，或回覆 ${c('default')} 或 ${c('-')} 使用 ${c(suggested)}。`,
      askPlatformName: (kind: string, suggested: string) =>
        `請輸入實例名稱，平台識別碼會是 ${c(`${kind}-<名稱>`)}。回覆 ${c('default')} 或 ${c('-')} 使用 ${c(`${kind}-${suggested}`)}。`,
      invalidPlatformId: (kind: string) =>
        `平台識別碼格式為 ${c(`${kind}-<名稱>`)}，名稱可使用英文字母、數字、${c('_')}、${c('.')} 或 ${c('-')}。`,
      completeCancelled: (id: string) =>
        `${id} 的設定已儲存，已取消最後的選用步驟。`,
      completeFailed: (id: string) =>
        `${id} 的設定已儲存，無法完成最後的選用步驟。`,
      automatic: '自動執行',
      unspecified: '未提供提示說明',
      private: '（私訊）',
      hiddenInput: '（隱藏輸入）',
      savesAfter: (step: number, text: string) => `第 ${step} 步${text}`,
      savesConfig: '所有步驟及檢查通過後儲存工作區設定',
      saving: (details: string[]) => `儲存時機：${details.join('；')}。`,
      stagingPlan: '請登入並回答提示。所有檢查通過後會儲存或啟用設定結果。',
      canCancel: `隨時可以傳 ${c('/cancel')} 取消`,
      progress: (step: number, total: number) => `（${step}/${total}）`,
      stepMessage: (progress: string, text: string) => `${progress}${text}`,
      question: (
        step: string,
        question: number,
        total: number,
        text: string,
        maximum = false,
      ) =>
        `${step} · 第 ${question} 題，${maximum ? '最多' : '共'} ${total} 題：${text}`,
      directMessage: '這個私訊',
      origin: (name: string) => `設定來自「${name}」。`,
      idle: '目前沒有進行中的設定',
      cancelled: (credentials: string[]) => {
        const saved = [
          ...(credentials.length ? [`憑證（${credentials.join('、')}）`] : []),
        ];
        return saved.length
          ? `已取消設定，本次已儲存${saved.join('、')}。${credentials.length ? '重新執行設定可覆寫憑證。' : ''}`
          : '已取消設定，本次未儲存憑證或設定。';
      },
      replyPrivately: '請直接回覆目前的私訊設定提示以提交憑證。',
      useDirectMessage: '請在機器人的私訊中提交設定憑證。',
      ownerStep: '此設定步驟需要由主人執行。',
      setupCannotStage: '此外掛無法準備儲存這項設定。',
      changedOwner: '設定期間，平台或主人身分已變更。',
      alreadyRunning: `已有設定流程進行中。請完成設定，或在原聊天室傳 ${c('/cancel')}。`,
      sendingPrivately: '憑證輸入提示將透過私訊傳送。請在私訊完成這個步驟。',
      reply: '請直接回覆這則訊息。',
      expired: '設定提示已過期。請重新執行指令繼續。',
      disabled: (id: string) =>
        `${c(id)} 已登入。此項目在工作區設定中處於停用狀態。`,
      attached: (id: string) => `${c(id)} 已接上。`,
      saved: (id: string) => `${c(id)} 的設定已儲存，目前尚未接上。`,
      checkStatus: `請執行 ${c('/status')} 查看最新狀態。`,
      failed: '無法完成設定。請檢查工作區後重新執行指令繼續。',
      invalidId: `實例識別碼只能使用英文字母、數字、${c('_')}、${c('.')} 或 ${c('-')}，且須以英文字母、數字或 ${c('_')} 開頭。`,
      loginMissing: '找不到使用此識別碼的代理程式或平台。',
      ambiguousLogin:
        '代理程式和平台使用了相同的識別碼。請先變更其中一個識別碼再登入。',
      loginActivationFailed: '新登入無法啟動，已還原原本的登入。',
      loginFromAnotherPlatform: `請從另一個平台或終端機執行 ${c('/setup login')}，以便接收登入結果。`,
      noSteps: (login: boolean, category: string, kind: string) =>
        `${category === 'agent' ? '代理程式' : '平台'} ${kind} 沒有提供${login ? '登入步驟' : '引導設定'}。`,
      pendingId:
        '此識別碼已由另一種類型的插件用於進行中的設定。請使用不同的識別碼。',
      configuredId: '此插件識別碼已在設定中使用。請選擇不同的識別碼。',
      busy: '另一個設定流程正在進行。請等它完成後再試。',
      leaseExpired: '設定工作已逾時。請重新執行設定指令。',
      missingCheck: (id: string) => `插件未回報檢查項目 ${id}。`,
      changedConfig: '設定流程進行期間，工作區設定已變更。',
      testFailed:
        '測試回合失敗。請檢查代理程式的登入狀態、模型存取權限和連線後重新執行設定。',
    },
  },
};

export function systemMessages(locale: Config['locale']) {
  return messages[locale];
}

export function updatePrompt(
  locale: Config['locale'],
  proposal: UpdateProposal,
  useButtons: boolean,
) {
  const m = systemMessages(locale).update;
  return [
    m.title,
    ...updateSummary(m, proposal),
    '',
    m.approvalEffect,
    ...(proposal.compareUrl ? ['', m.compare(proposal.compareUrl)] : []),
    ...(useButtons ? [] : ['', m.reply]),
  ].join('\n');
}

function updateSummary(
  m: ReturnType<typeof systemMessages>['update'],
  { from, to, commitCount, commits, migrations }: UpdateProposal,
) {
  const listedCommits = commits.slice(0, updateCommitLimit);
  const more = commitCount - listedCommits.length;
  return [
    m.versions(from.slice(0, 7), to.slice(0, 7), commitCount),
    ...listedCommits.map(
      ({ sha, subject }) => `• ${sha.slice(0, 7)} ${subject}`,
    ),
    ...(more > 0 ? [m.more(more)] : []),
    migrations ? m.migrations : m.noMigrations,
  ];
}

export function updateReportText(
  locale: Config['locale'],
  report: UpdateReport,
  automatic?: UpdateProposal,
): string {
  const m = systemMessages(locale).update;
  const withFailedRevision = (text: string) =>
    automatic ? `${text}\n${m.markedFailed(automatic.to.slice(0, 7))}` : text;
  switch (report.kind) {
    case 'previously_failed':
      return m.previouslyFailed(report.sha.slice(0, 7));
    case 'awaiting_approval':
      return m.awaitingApproval(report.sha.slice(0, 7));
    case 'updated':
      return automatic
        ? [
            m.automaticallyUpdated,
            ...updateSummary(m, automatic),
            ...(automatic.compareUrl
              ? ['', m.compare(automatic.compareUrl)]
              : []),
          ].join('\n')
        : m.updated(report.sha.slice(0, 7));
    case 'rolled_back':
      return withFailedRevision(
        m.rolledBack(
          report.sha.slice(0, 7),
          report.reason.kind === 'health_failed'
            ? m.healthFailed(updateHealthText(m.health, report.reason.failure))
            : m.launcherFailed(report.reason.detail),
        ),
      );
    case 'rollback_unhealthy':
      return withFailedRevision(
        m.rollbackUnhealthy(updateHealthText(m.health, report.failure)),
      );
    case 'revision_changed':
      return m.revisionChanged;
    case 'built_revision_changed':
      return withFailedRevision(m.builtRevisionChanged);
    case 'idle_timeout':
      return m.idleTimeout(report.minutes);
    case 'deploy_failed':
      return withFailedRevision(
        report.step === 'backup'
          ? m.backupFailed(report.detail)
          : m.switchFailed(report.detail),
      );
    case 'build_failed':
      return withFailedRevision(
        m.buildFailed(m.buildSteps[report.step], report.detail),
      );
    case 'check_failed':
      return m.checkFailed(report.detail);
  }
}

function updateHealthText(
  m: ReturnType<typeof systemMessages>['update']['health'],
  failure: UpdateHealthFailure,
) {
  const { logTail } = failure;
  const reason = () => {
    switch (failure.kind) {
      case 'revision_mismatch':
        return m.revisionMismatch(failure.sha.slice(0, 7));
      case 'schema_mismatch':
        return m.schemaMismatch;
      case 'timed_out':
        return m.timedOut;
      case 'gateway_error':
        return m.gatewayError(failure.detail);
      case 'unattached':
        return m.unattached(failure.detail);
    }
  };
  return reason() + (logTail ? `\n${logTail}` : '');
}
