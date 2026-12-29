import express, { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import dotenv from 'dotenv';
import {
  checkLocalCommand,
  checkOnlineSandbox,
  executeCodeSmart,
  getSandboxMode,
} from './sandboxExecutor';

dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json({ limit: '10mb' }));

interface ExecuteRequest {
  language: 'c' | 'cpp' | 'python' | 'java' | 'javascript';
  code: string;
  input?: string;
}

// Check which compilers and runtimes are installed locally or available via cloud sandbox
app.get('/api/runtimes', async (_req: Request, res: Response) => {
  const [cLocal, cppLocal, pyLocal, javaLocal, nodeLocal, cloudAvailable] = await Promise.all([
    checkLocalCommand('gcc'),
    checkLocalCommand('g++'),
    checkLocalCommand('python3'),
    checkLocalCommand('javac'),
    checkLocalCommand('node'),
    checkOnlineSandbox(),
  ]);

  const cOk = cLocal.available || cloudAvailable;
  const cppOk = cppLocal.available || cloudAvailable;
  const pyOk = pyLocal.available || cloudAvailable;
  const javaOk = javaLocal.available || cloudAvailable;
  const jsOk = nodeLocal.available || cloudAvailable;

  res.json({
    c: cOk,
    cpp: cppOk,
    python: pyOk,
    java: javaOk,
    javascript: jsOk,
    cloudSandboxActive: cloudAvailable,
    sandboxMode: getSandboxMode(),
    executionEngines: {
      c: cLocal.available ? 'local' : cloudAvailable ? 'wandbox_cloud' : 'none',
      cpp: cppLocal.available ? 'local' : cloudAvailable ? 'wandbox_cloud' : 'none',
      python: pyLocal.available ? 'local' : cloudAvailable ? 'wandbox_cloud' : 'none',
      java: javaLocal.available ? 'local' : cloudAvailable ? 'wandbox_cloud' : 'none',
      javascript: nodeLocal.available ? 'local' : cloudAvailable ? 'wandbox_cloud' : 'none',
    },
    versions: {
      c: cLocal.available
        ? `${cLocal.version} [Local Sandbox]`
        : cloudAvailable
          ? 'GCC HEAD (Wandbox Cloud Sandbox)'
          : 'Unavailable',
      cpp: cppLocal.available
        ? `${cppLocal.version} [Local Sandbox]`
        : cloudAvailable
          ? 'G++ HEAD (Wandbox Cloud Sandbox)'
          : 'Unavailable',
      python: pyLocal.available
        ? `${pyLocal.version} [Local Sandbox]`
        : cloudAvailable
          ? 'Python 3 (Wandbox Cloud Sandbox)'
          : 'Unavailable',
      java: javaLocal.available
        ? `${javaLocal.version} [Local Sandbox]`
        : cloudAvailable
          ? 'OpenJDK 21 (Wandbox Cloud Sandbox)'
          : 'Unavailable',
      javascript: nodeLocal.available
        ? `${nodeLocal.version} [Local Sandbox]`
        : cloudAvailable
          ? 'Node.js (Wandbox Cloud Sandbox)'
          : 'Unavailable',
    },
  });
});

// Secure code execution endpoint with local & online sandboxing
app.post('/api/execute', async (req: Request, res: Response) => {
  const { language, code, input = '' } = req.body as ExecuteRequest;

  if (!language || !code) {
    res.status(400).json({
      success: false,
      status: 'runtime_error',
      message: 'Language and code are required.',
    });
    return;
  }

  try {
    const result = await executeCodeSmart(language, code, input);
    res.json(result);
  } catch (err: any) {
    res.json({
      success: false,
      status: 'runtime_error',
      stdout: '',
      stderr: err.message || 'Execution error',
      message: err.message,
    });
  }
});

// Mount Vite middleware in development mode
async function startServer() {
  const isDev = process.env.NODE_ENV !== 'production';

  if (isDev) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static('dist'));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Pseudocode Compiler Server running on port ${PORT}`);
  });
}

startServer();
