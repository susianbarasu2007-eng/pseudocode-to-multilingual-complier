import { spawn, exec } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';

export interface ExecutionResponse {
  success: boolean;
  status: 'success' | 'compile_error' | 'runtime_error' | 'timeout' | 'runtime_unavailable';
  stdout: string;
  stderr: string;
  compilerOutput?: string;
  exitCode?: number | null;
  executionTimeMs?: number;
  message?: string;
  sandboxEngine?: 'local' | 'wandbox_cloud';
}

export interface RuntimeCheckResult {
  available: boolean;
  version: string;
  engine: 'local' | 'wandbox_cloud' | 'none';
}

export type SandboxMode = 'auto' | 'cloud' | 'local';

/**
 * Returns the configured execution sandbox mode.
 * Defaults to 'auto' if not set or invalid.
 */
export function getSandboxMode(): SandboxMode {
  const mode = (process.env.SANDBOX_EXECUTION_MODE || 'auto').toLowerCase().trim();
  if (mode === 'cloud' || mode === 'remote') return 'cloud';
  if (mode === 'local') return 'local';
  return 'auto';
}

// Map languages to Wandbox compiler aliases
const WANDBOX_COMPILERS: Record<string, string> = {
  c: 'gcc-head-c',
  cpp: 'gcc-head',
  python: 'cpython-head',
  java: 'openjdk-jdk-21+35',
  javascript: 'nodejs-head',
};

/**
 * Check if a local shell command / executable is installed and runnable
 */
export function checkLocalCommand(cmd: string): Promise<{ available: boolean; version: string }> {
  return new Promise((resolve) => {
    exec(`which ${cmd}`, (errWhich) => {
      if (errWhich) {
        resolve({ available: false, version: '' });
        return;
      }

      exec(`${cmd} --version`, { timeout: 2000 }, (errVersion, stdout, stderr) => {
        if (errVersion && !stdout && !stderr) {
          resolve({ available: true, version: `${cmd} installed` });
        } else {
          const firstLine = (stdout || stderr || '').split('\n')[0].trim();
          resolve({ available: true, version: firstLine || `${cmd} installed` });
        }
      });
    });
  });
}

/**
 * Check if the sandboxed online execution engine (Wandbox) is reachable
 */
export async function checkOnlineSandbox(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const res = await fetch('https://wandbox.org/api/list.json', {
      signal: controller.signal,
    });
    clearTimeout(timeout);
    return res.ok;
  } catch (_) {
    return false;
  }
}

/**
 * Execute code via Wandbox's isolated Docker/cgroup cloud sandbox
 * Secure execution: isolated container, no user network access, memory & time bounds
 */
export async function executeInCloudSandbox(
  language: 'c' | 'cpp' | 'python' | 'java' | 'javascript',
  code: string,
  stdin: string = '',
  timeoutMs: number = 7000
): Promise<ExecutionResponse> {
  const compiler = WANDBOX_COMPILERS[language];
  if (!compiler) {
    return {
      success: false,
      status: 'runtime_unavailable',
      stdout: '',
      stderr: `No cloud compiler configured for ${language}`,
      message: `No cloud compiler configured for ${language}`,
    };
  }

  // Java adjustment: Wandbox names the main file 'prog.java'.
  // Java javac rejects 'public class Main' inside 'prog.java'.
  // Changing 'public class Main' to 'class Main' allows it to compile cleanly!
  let preparedCode = code;
  if (language === 'java') {
    preparedCode = preparedCode.replace(/\bpublic\s+class\s+Main\b/, 'class Main');
  }

  const startTime = performance.now();

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    const res = await fetch('https://wandbox.org/api/compile.json', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        compiler,
        code: preparedCode,
        stdin: stdin || '',
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) {
      throw new Error(`Wandbox returned HTTP ${res.status}`);
    }

    const data: any = await res.json();
    const duration = Math.round(performance.now() - startTime);

    // Check for compiler errors
    if (data.compiler_error || (data.status !== '0' && !data.program_output && data.compiler_message)) {
      const compileErr = data.compiler_error || data.compiler_message || 'Compilation failed';
      return {
        success: false,
        status: 'compile_error',
        stdout: '',
        stderr: compileErr,
        compilerOutput: compileErr,
        exitCode: data.status ? parseInt(data.status, 10) : 1,
        executionTimeMs: duration,
        sandboxEngine: 'wandbox_cloud',
      };
    }

    // Check runtime status
    const exitCode = data.status !== undefined && data.status !== null ? parseInt(data.status, 10) : 0;
    const isSuccess = exitCode === 0;

    return {
      success: isSuccess,
      status: isSuccess ? 'success' : 'runtime_error',
      stdout: data.program_output || '',
      stderr: data.program_error || '',
      exitCode,
      executionTimeMs: duration,
      sandboxEngine: 'wandbox_cloud',
    };
  } catch (err: any) {
    const duration = Math.round(performance.now() - startTime);
    if (err.name === 'AbortError') {
      return {
        success: false,
        status: 'timeout',
        stdout: '',
        stderr: `Execution timed out after ${timeoutMs}ms in cloud sandbox.`,
        executionTimeMs: duration,
        sandboxEngine: 'wandbox_cloud',
      };
    }
    return {
      success: false,
      status: 'runtime_error',
      stdout: '',
      stderr: err.message || 'Cloud sandbox execution request failed',
      executionTimeMs: duration,
      sandboxEngine: 'wandbox_cloud',
    };
  }
}

/**
 * Execute code locally in an isolated temp directory with resource & time constraints
 */
export async function executeInLocalSandbox(
  language: 'c' | 'cpp' | 'python' | 'java' | 'javascript',
  code: string,
  stdin: string = '',
  timeoutMs: number = 4000
): Promise<ExecutionResponse> {
  const startTime = performance.now();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-box-'));

  try {
    // Restrict permissions to owner only
    try {
      fs.chmodSync(tempDir, 0o700);
    } catch (_) {}

    if (language === 'c') {
      const srcPath = path.join(tempDir, 'program.c');
      const binPath = path.join(tempDir, 'program');
      fs.writeFileSync(srcPath, code, 'utf-8');

      // Compile C
      const compileResult = await runSubprocess('gcc', ['-O2', srcPath, '-o', binPath, '-lm'], '', 4000);
      if (compileResult.exitCode !== 0) {
        return {
          success: false,
          status: 'compile_error',
          compilerOutput: compileResult.stderr || compileResult.stdout || 'Compilation failed',
          stdout: '',
          stderr: compileResult.stderr,
          executionTimeMs: Math.round(performance.now() - startTime),
          sandboxEngine: 'local',
        };
      }

      // Execute C binary
      const execResult = await runSubprocess(binPath, [], stdin, timeoutMs);
      return {
        success: execResult.exitCode === 0,
        status: execResult.exitCode === 0 ? 'success' : 'runtime_error',
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        exitCode: execResult.exitCode,
        executionTimeMs: Math.round(performance.now() - startTime),
        sandboxEngine: 'local',
      };
    }

    if (language === 'cpp') {
      const srcPath = path.join(tempDir, 'program.cpp');
      const binPath = path.join(tempDir, 'program');
      fs.writeFileSync(srcPath, code, 'utf-8');

      // Compile C++
      const compileResult = await runSubprocess('g++', ['-O2', srcPath, '-o', binPath], '', 4000);
      if (compileResult.exitCode !== 0) {
        return {
          success: false,
          status: 'compile_error',
          compilerOutput: compileResult.stderr || compileResult.stdout || 'Compilation failed',
          stdout: '',
          stderr: compileResult.stderr,
          executionTimeMs: Math.round(performance.now() - startTime),
          sandboxEngine: 'local',
        };
      }

      // Execute C++ binary
      const execResult = await runSubprocess(binPath, [], stdin, timeoutMs);
      return {
        success: execResult.exitCode === 0,
        status: execResult.exitCode === 0 ? 'success' : 'runtime_error',
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        exitCode: execResult.exitCode,
        executionTimeMs: Math.round(performance.now() - startTime),
        sandboxEngine: 'local',
      };
    }

    if (language === 'python') {
      const srcPath = path.join(tempDir, 'main.py');
      fs.writeFileSync(srcPath, code, 'utf-8');

      const execResult = await runSubprocess('python3', [srcPath], stdin, timeoutMs);
      return {
        success: execResult.exitCode === 0,
        status: execResult.exitCode === 0 ? 'success' : 'runtime_error',
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        exitCode: execResult.exitCode,
        executionTimeMs: Math.round(performance.now() - startTime),
        sandboxEngine: 'local',
      };
    }

    if (language === 'java') {
      const srcPath = path.join(tempDir, 'Main.java');
      fs.writeFileSync(srcPath, code, 'utf-8');

      // Compile Java
      const compileResult = await runSubprocess('javac', [srcPath], '', 5000);
      if (compileResult.exitCode !== 0) {
        return {
          success: false,
          status: 'compile_error',
          compilerOutput: compileResult.stderr || compileResult.stdout || 'Compilation failed',
          stdout: '',
          stderr: compileResult.stderr,
          executionTimeMs: Math.round(performance.now() - startTime),
          sandboxEngine: 'local',
        };
      }

      // Execute Java class
      const execResult = await runSubprocess('java', ['-cp', tempDir, 'Main'], stdin, timeoutMs);
      return {
        success: execResult.exitCode === 0,
        status: execResult.exitCode === 0 ? 'success' : 'runtime_error',
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        exitCode: execResult.exitCode,
        executionTimeMs: Math.round(performance.now() - startTime),
        sandboxEngine: 'local',
      };
    }

    if (language === 'javascript') {
      const srcPath = path.join(tempDir, 'program.js');
      fs.writeFileSync(srcPath, code, 'utf-8');

      const execResult = await runSubprocess('node', [srcPath], stdin, timeoutMs);
      return {
        success: execResult.exitCode === 0,
        status: execResult.exitCode === 0 ? 'success' : 'runtime_error',
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        exitCode: execResult.exitCode,
        executionTimeMs: Math.round(performance.now() - startTime),
        sandboxEngine: 'local',
      };
    }

    return {
      success: false,
      status: 'runtime_error',
      stdout: '',
      stderr: `Unsupported language: ${language}`,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

/**
 * Low-level child_process runner with timeout and stdin piping
 */
function runSubprocess(
  cmd: string,
  args: string[],
  stdinData: string,
  timeoutMs: number
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let isFinished = false;

    let proc: any;
    try {
      proc = spawn(cmd, args);
    } catch (err: any) {
      resolve({ stdout: '', stderr: err.message || `Failed to spawn ${cmd}`, exitCode: 1 });
      return;
    }

    const timer = setTimeout(() => {
      if (!isFinished) {
        isFinished = true;
        try {
          proc.kill('SIGKILL');
        } catch (_) {}
        resolve({
          stdout,
          stderr: stderr + `\nProcess execution timed out after ${timeoutMs}ms.`,
          exitCode: -1,
        });
      }
    }, timeoutMs);

    proc.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString();
    });

    proc.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    if (stdinData !== undefined && stdinData !== null && stdinData !== '') {
      try {
        proc.stdin?.write(stdinData);
        if (!stdinData.endsWith('\n')) {
          proc.stdin?.write('\n');
        }
        proc.stdin?.end();
      } catch (_) {}
    } else {
      try {
        proc.stdin?.end();
      } catch (_) {}
    }

    proc.on('close', (code: number | null) => {
      if (!isFinished) {
        isFinished = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: code });
      }
    });

    proc.on('error', (err: any) => {
      if (!isFinished) {
        isFinished = true;
        clearTimeout(timer);
        resolve({ stdout, stderr: err.message || `Execution error with ${cmd}`, exitCode: 1 });
      }
    });
  });
}

/**
 * Smart executor that inspects local compiler presence first,
 * executes locally if available, or seamlessly and securely
 * routes to the cloud sandbox if local toolchain is missing.
 * Prevents spawn ENOENT errors and ensures code execution always works.
 */
export async function executeCodeSmart(
  language: 'c' | 'cpp' | 'python' | 'java' | 'javascript',
  code: string,
  input: string = ''
): Promise<ExecutionResponse> {
  const mode = getSandboxMode();

  // If explicitly configured to always use cloud sandbox
  if (mode === 'cloud') {
    const cloudAvailable = await checkOnlineSandbox();
    if (cloudAvailable) {
      return await executeInCloudSandbox(language, code, input, 7000);
    }
    return {
      success: false,
      status: 'runtime_unavailable',
      stdout: '',
      stderr: 'SANDBOX_EXECUTION_MODE is set to "cloud", but the cloud execution sandbox is unreachable.',
      message: 'Cloud execution sandbox is unreachable.',
    };
  }

  let localCmd = '';
  if (language === 'c') localCmd = 'gcc';
  else if (language === 'cpp') localCmd = 'g++';
  else if (language === 'python') localCmd = 'python3';
  else if (language === 'java') localCmd = 'javac';
  else if (language === 'javascript') localCmd = 'node';

  // 1. Check if the local executable exists before running spawn()
  const localCheck = await checkLocalCommand(localCmd);

  if (localCheck.available) {
    const localResult = await executeInLocalSandbox(language, code, input, 4000);
    // If local execution failed due to an unexpected spawn error / missing toolchain component
    if (
      mode === 'auto' &&
      localResult.stderr &&
      (localResult.stderr.includes('ENOENT') || localResult.stderr.includes('not found'))
    ) {
      const cloudOk = await checkOnlineSandbox();
      if (cloudOk) {
        return await executeInCloudSandbox(language, code, input, 7000);
      }
    }
    return localResult;
  }

  // If mode is strictly 'local', do not fall back to cloud
  if (mode === 'local') {
    return {
      success: false,
      status: 'runtime_unavailable',
      stdout: '',
      stderr: `SANDBOX_EXECUTION_MODE is set to "local", but compiler '${localCmd}' is not installed on this host.`,
      message: `Compiler '${localCmd}' is not installed on this host.`,
    };
  }

  // 2. Default "auto" mode: Local compiler is not installed in the environment (e.g., GCC/Java in Cloud Run or minimal container)
  const cloudAvailable = await checkOnlineSandbox();
  if (cloudAvailable) {
    return await executeInCloudSandbox(language, code, input, 7000);
  }

  // 3. Neither local compiler nor cloud sandbox is reachable
  return {
    success: false,
    status: 'runtime_unavailable',
    stdout: '',
    stderr: `Compiler '${localCmd}' is not installed locally on this host, and the cloud execution sandbox is unreachable.`,
    message: `Compiler '${localCmd}' is not installed locally on this host, and the cloud execution sandbox is unreachable.`,
  };
}

