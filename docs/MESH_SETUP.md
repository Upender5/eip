# Stage 15 Windows mesh walkthrough

EIP uses a controller and a paired worker. The controller authorizes jobs and
keeps state in SQLite. The worker runs repository analysis in an explicitly
selected local directory. The result contains file count, warning count,
completeness, and recognized technology names. Run the worker under a regular
OS account with read access only to the projects it serves. Store controller
and worker credentials in their own OS-protected user directories.

## 1. Build and prepare a controller

Use this synthetic setup first. The commands create a new database and use
the OpenSSL executable bundled with a standard Git for Windows installation
to generate a 30-day TLS certificate. The certificate identifies the listener
and encrypts the connection. Keep `controller.key` on the controller and copy
only `controller.pem` to the worker through a trusted channel. The commands
below use loopback for a single workstation check.

```powershell
Set-Location -LiteralPath 'E:\eip-workspace\eip'
npm.cmd run build
$base = Join-Path $env:LOCALAPPDATA ('eip-mesh-demo-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $base | Out-Null
$base
$db = Join-Path $base 'controller.sqlite'
$cert = Join-Path $base 'controller.pem'
$key = Join-Path $base 'controller.key'
$ip = '127.0.0.1'
$openssl = 'C:\Program Files\Git\usr\bin\openssl.exe'
& $openssl req -x509 -newkey rsa:2048 -nodes -days 30 -keyout $key -out $cert -subj '/CN=EIP mesh controller' -addext "subjectAltName=IP:$ip"
node dist/cli.js identity --db $db init
node dist/cli.js identity --db $db user-add alice 'Alice'
node dist/cli.js identity --db $db workspace-add alpha alice 'Alpha'
node dist/cli.js identity --db $db project-add alpha inventory 'Inventory'
node dist/cli.js mesh serve --db $db --cert $cert --key $key --listen $ip --port 4190
```

Expect `Mesh controller listening` and keep the terminal open. To use an
existing database, make a private backup with `identity --db <file> backup
<new-file>` before `identity init` upgrades it to the current schema. Restoring a
snapshot invalidates worker credentials and invitations and cancels unfinished
jobs. If Git is installed elsewhere, find `openssl.exe` in its `usr\bin`
directory. If the TLS port is occupied, use another port consistently in the
listener and worker endpoint.

## 2. Pair a worker and run one scan

In a second controller terminal, run from the EIP checkout. Use the `$base`
printed in step 1 and keep the five-minute invitation private.

```powershell
$base = Read-Host 'Controller demo directory'
$db = Join-Path $base 'controller.sqlite'
(node dist/cli.js mesh invite alpha inventory worker-one --db $db | ConvertFrom-Json).code
```

In a worker terminal, run from an EIP checkout built with `npm.cmd run build`.
Prepare a separate worker directory and set `$cert` to the trusted controller
certificate. On the same workstation use the controller file directly.

```powershell
$cert = Read-Host 'Full path to controller.pem'
$controller = 'https://127.0.0.1:4190'
$worker = Join-Path $env:LOCALAPPDATA ('eip-worker-demo-' + [guid]::NewGuid())
$repo = Join-Path $worker 'sample-repository'
New-Item -ItemType Directory -Path $worker, $repo | Out-Null
[IO.File]::WriteAllText((Join-Path $repo 'package.json'), '{}')
[IO.File]::WriteAllText((Join-Path $repo 'worker-only.js'), 'export const ready = true;')
$identity = Join-Path $worker 'worker.json'
try {
  $entered = Read-Host 'Paste one-time invitation' -AsSecureString
  $env:EIP_MESH_INVITATION = [System.Net.NetworkCredential]::new('', $entered).Password
  node dist/cli.js mesh pair --controller $controller --cert $cert --identity $identity
} finally {
  Remove-Item Env:EIP_MESH_INVITATION -ErrorAction SilentlyContinue
}
```

In the second controller terminal, queue the job. In the worker terminal, run
the second command. Back in the controller terminal, check the job status.

```powershell
$job = (node dist/cli.js mesh queue alpha inventory worker-one --db $db | ConvertFrom-Json).id
# Run in the worker terminal:
node dist/cli.js mesh work --controller $controller --cert $cert --identity $identity --workspace alpha --project inventory --repo $repo
# Run in the second controller terminal:
node dist/cli.js mesh status $job --db $db
```

Expect `completed`, `fileCount` of `2`, `complete` of `true`, and technology
`Node.js`. Check the result contains no repository paths, filenames, or source
text. The worker can use `--watch` to poll every two seconds while connected.
It pauses for five seconds between attempts after a network interruption.
Use `Ctrl+C` to stop the controller or worker. The mesh scan uses no model
tokens and needs no model server.

## 3. Verify denial and recovery

| Case                     | What to try and expect                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wrong project            | Run `mesh work` with `--project other`. The worker rejects the binding before it claims a job.                                                                            |
| Invitation reuse         | Pair to a new credential filename with the same code. The controller rejects it with HTTP 403.                                                                            |
| Wrong certificate        | Pair with a valid PEM from a different certificate. TLS verification fails before the invitation is sent.                                                                 |
| Disconnect and reconnect | Start `mesh work --watch`, stop the controller, and wait for `disconnected`. Restart with the same IP, port, key and certificate. Expect `reconnected`.                   |
| Job interrupted mid-scan | The controller can requeue an expired lease after 60 seconds, up to two attempts total. A result from the first lease is rejected after reassignment.                     |
| Revocation and rotation  | Run `mesh revoke worker-one --db $db`. Old credentials get HTTP 403 and unfinished jobs are cancelled. Invite `worker-one` again and pair with a new credential filename. |
| Audit                    | Run `mesh audit worker-one --db $db`. Expect invitation, pair, and revoke events without credentials.                                                                     |

Run `npm.cmd run check` for the full quality gate. Run
`npm.cmd test -- tests/core/mesh.test.ts` for the mesh suite. The HTTPS test
creates disposable certificates and uses OpenSSL from PATH, the Git for
Windows location above, or `EIP_TEST_OPENSSL`. It skips if those are unavailable.

## 4. Repeat across two physical devices

1. Build the same EIP version on both machines. Use the controller's private
   LAN IPv4 in `$ip` before generating the certificate and starting the server.
   On the worker, use `https://<controller-private-ip>:4190`.
2. Copy the public certificate through a trusted channel. If needed, allow
   inbound TCP 4190 on the controller's private network profile for the chosen
   worker IP. From the worker, `Test-NetConnection <controller-private-ip>
-Port 4190` checks TCP reachability. Do not forward the port at the router.
3. Repeat the successful scan, wrong-project and revoked-credential checks.
   Disconnect and reconnect the worker network during `--watch`. Capture the
   results and confirm the credential, absolute path, and source never appear
   in the controller's saved result.

The mesh only needs a network connection and a machine that can run the EIP CLI.
Mobile control is a separate client role for future work. An approved phone could
view job status, approve actions, and revoke devices through the controller with
credentials held in Android Keystore or iOS Keychain. Mobile access and
hardware-backed worker identity are outside the checks in this walkthrough.
