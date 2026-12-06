import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import type { FindingsTreeProvider } from '../providers/findingsTreeProvider';
import type { Finding } from '../types';
import { ApiError, apiBaseUrl, checkHealth, getFindings, getScan, submitScan } from '../services/apiClient';
import { githubSession, requireGitHubSession } from '../services/githubAuth';
import { openDashboard, scanPath } from '../utils/dashboard';
import { showApiError } from '../utils/errors';
import { findLockfiles, projectName, readLockfile } from '../utils/workspace';

const CLIENT = 'vscode-extension/0.1.6';
const POLL_INTERVAL_MS = 2_000;
const POLL_LIMIT_MS = 120_000;
const AUTO_SCAN_CONSENT_KEY = 'provenyx.autoScanConsent';
const SEND_CHOICE = 'Send to Provenyx API';
const ALWAYS_SEND_CHOICE = 'Always Send for This Workspace';

/** Dependency content last sent (or declined) per lockfile, so unchanged rewrites never re-prompt or re-scan. */
const lastHandledContent = new Map<string, string>();

/** Set for scans started by the lockfile watcher or on project open, which must stay quiet unless there are findings. */
export interface AutoScanOptions {
  workspaceState: vscode.Memento;
}

/**
 * Reads a supported dependency lockfile and, after explicit confirmation, sends it to the Provenyx API.
 * Never installs or executes anything from the scanned project.
 */
export async function scanDependencies(tree: FindingsTreeProvider, target?: vscode.Uri, auto?: AutoScanOptions): Promise<void> {
  if (!vscode.workspace.workspaceFolders?.length) {
    if (!auto) void vscode.window.showWarningMessage('Provenyx: Open a project folder to scan its dependencies.');
    return;
  }

  // Automatic scans never prompt for sign-in; the user can run the scan command for that.
  const session = auto ? await Promise.resolve(githubSession(false)).catch(() => undefined) : await requireGitHubSession();
  if (!session) return;

  const uri = target ?? (await pickLockfile());
  if (!uri) return;
  const relPath = vscode.workspace.asRelativePath(uri);

  let lockfile;
  try {
    lockfile = await readLockfile(uri);
  } catch (err) {
    if (!auto) void vscode.window.showErrorMessage(`Provenyx: ${(err as Error).message}`);
    return;
  }

  const key = uri.toString();
  const contentHash = createHash('sha256').update(JSON.stringify(lockfile)).digest('hex');
  if (auto && lastHandledContent.get(key) === contentHash) return;

  if (!(auto && auto.workspaceState.get<boolean>(AUTO_SCAN_CONSENT_KEY))) {
    const base = apiBaseUrl();
    const choices = auto ? [SEND_CHOICE, ALWAYS_SEND_CHOICE] : [SEND_CHOICE];
    const choice = await vscode.window.showInformationMessage(
      `Provenyx found ${relPath}.`,
      {
        modal: true,
        detail:
          `Send dependency data from ${relPath} to ${base}?\n\n` +
          'No source files are uploaded and no packages are installed or executed.' +
          (auto ? '\n\nChoose "Always Send" to scan future dependency changes in this workspace without asking.' : ''),
      },
      ...choices,
    );
    if (choice === ALWAYS_SEND_CHOICE && auto) {
      await auto.workspaceState.update(AUTO_SCAN_CONSENT_KEY, true);
    } else if (choice !== SEND_CHOICE) {
      // Don't ask again for the same dependency content after a decline.
      if (auto) lastHandledContent.set(key, contentHash);
      return;
    }
  }

  const scanId = await vscode.window.withProgress(
    auto
      ? { location: vscode.ProgressLocation.Window, title: 'Provenyx: Scanning dependencies' }
      : { location: vscode.ProgressLocation.Notification, title: 'Provenyx: Submitting lockfile…' },
    async () => {
      try {
        await checkHealth();
        tree.setBackend('connected');
      } catch (err) {
        tree.setBackend('unreachable');
        fail(tree, err, undefined, !auto);
        return undefined;
      }
      try {
        const res = await submitScan(
          { lockfile, project_name: lockfile.name ?? projectName(), client: CLIENT },
          session.accessToken,
        );
        lastHandledContent.set(key, contentHash);
        tree.setLastScan({ kind: 'in-progress', scanId: res.scan_id, status: 'accepted', message: res.message, at: new Date() });
        if (!auto) {
          void vscode.window.showInformationMessage(`Provenyx: ${res.message}`, 'Open in Dashboard').then((pick) => {
            if (pick) void openDashboard(scanPath(res.scan_id));
          });
        }
        return res.scan_id;
      } catch (err) {
        fail(tree, err, undefined, !auto);
        return undefined;
      }
    },
  );

  if (scanId) await followScan(tree, scanId, session.accessToken, !auto);
}

/**
 * Polls the scan until it completes or fails, then loads findings.
 * Stops quietly if the API does not provide scan status yet, or if a newer scan replaced this one.
 */
async function followScan(tree: FindingsTreeProvider, scanId: string, accessToken: string, notifyErrors: boolean): Promise<void> {
  const isCurrent = () => {
    const s = tree.lastScan;
    return s.kind === 'in-progress' && s.scanId === scanId;
  };
  const deadline = Date.now() + POLL_LIMIT_MS;

  while (Date.now() < deadline && isCurrent()) {
    let scan;
    try {
      scan = await getScan(scanId, accessToken);
    } catch {
      return; // transient error: keep the "accepted" state; the dashboard can still show the scan
    }
    if (!scan || !isCurrent()) return;

    if (scan.status === 'failed') {
      fail(tree, new ApiError(scan.error ?? 'The scan failed.'), scanId, notifyErrors);
      return;
    }
    if (scan.status === 'complete') {
      let findings: Finding[] | undefined;
      try {
        findings = await getFindings(scanId, accessToken);
      } catch {
        findings = undefined;
      }
      if (!isCurrent()) return;
      tree.setLastScan({ kind: 'complete', scan, findings, at: new Date() });
      if (findings?.length) {
        void vscode.window
          .showInformationMessage(`Provenyx: ${findings.length} finding(s) to review.`, 'Show Findings')
          .then((pick) => pick && vscode.commands.executeCommand('provenyx.showFindings'));
      }
      return;
    }
    tree.setLastScan({ kind: 'in-progress', scanId, status: scan.status, message: 'Analysis in progress.', at: new Date() });
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

async function pickLockfile(): Promise<vscode.Uri | undefined> {
  const found = await findLockfiles();
  if (found.length === 0) {
    void vscode.window.showWarningMessage(
      'Provenyx: No supported dependency file found. Supported ecosystems: JavaScript, PHP, Python, Go, Rust, JVM, .NET, Ruby, Dart, and Swift.',
    );
    return undefined;
  }
  if (found.length === 1) return found[0];
  const picked = await vscode.window.showQuickPick(
    found.map((uri) => ({ label: vscode.workspace.asRelativePath(uri), uri })),
    { placeHolder: 'Select a dependency lockfile to scan' },
  );
  return picked?.uri;
}

function fail(tree: FindingsTreeProvider, err: unknown, scanId: string | undefined, notify: boolean): void {
  const message = err instanceof ApiError ? err.message : 'Unexpected error while contacting the Provenyx API.';
  tree.setLastScan({ kind: 'failed', scanId, message, at: new Date() });
  if (notify) void showApiError(err);
}
