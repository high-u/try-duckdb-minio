import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { DuckDBInstance, DuckDBConnection } from '@duckdb/node-api'
import { nanoid } from 'nanoid'

type Task = {
  id: string
  title: string
  status: 'todo' | 'done'
  due: number | null
  created_at: number
  updated_at: number
}

// グローバル変数（initializeDatabase で初期化されることを保証）
let db: DuckDBInstance | null = null
let conn: DuckDBConnection | null = null
let initPromise: Promise<DuckDBConnection> | null = null

// データベース初期化（初回のみ実行）
async function initializeDatabase(): Promise<DuckDBConnection> {
  if (conn) return conn
  if (initPromise) return initPromise

  initPromise = (async () => {
    console.log('Starting database initialization...')
    db = await DuckDBInstance.create(':memory:')
    console.log('DB created')
    const connection = await db.connect()
    conn = connection
    console.log('Connected')

    await connection.run("INSTALL httpfs;")
    console.log('httpfs installed')
    await connection.run("LOAD httpfs;")
    console.log('httpfs loaded')

    await connection.run(`CREATE SECRET (
      TYPE s3,
      KEY_ID 'minioadmin',
      SECRET 'minioadmin',
      ENDPOINT 'localhost:9000',
      USE_SSL false,
      URL_STYLE 'path'
    );`)
    console.log('Secret created')

    // S3 からテーブルを効率的に構築
    try {
      await connection.run("CREATE TABLE tasks AS SELECT * FROM 's3://mybucket/tasks.parquet';")
      console.log('Loaded table from S3')
    } catch (error: unknown) {
      // ファイルが存在しない場合は空のテーブルを作成
      console.log('No file in S3, creating empty table')
      await connection.run(`
        CREATE TABLE tasks (
          id VARCHAR PRIMARY KEY,
          title VARCHAR,
          status VARCHAR,
          due INTEGER,
          created_at INTEGER,
          updated_at INTEGER
        );
      `)
      // 初回の空ファイルを S3 に作成
      try {
        await connection.run("COPY tasks TO 's3://mybucket/tasks.parquet' (FORMAT PARQUET);")
        console.log('Created empty file in S3')
      } catch (copyError: unknown) {
        const errorMessage = copyError instanceof Error ? copyError.message : String(copyError)
        console.log('Could not create file in S3:', errorMessage)
      }
    }

    console.log('Database initialized')
    return connection
  })()

  try {
    return await initPromise
  } catch (error) {
    initPromise = null
    conn = null
    throw error
  }
}

// S3 にデータを保存
async function saveToS3() {
  const connection = await initializeDatabase()
  await connection.run("COPY tasks TO 's3://mybucket/tasks.parquet' (FORMAT PARQUET, OVERWRITE true);")
  console.log('Data saved to S3')
}

const app = new Hono()

app.get('/', (c) => {
  return c.text('Hello Hono!')
})

// GET /tasks - タスク一覧取得
app.get('/tasks', async (c) => {
  console.log('GET /tasks')
  const connection = await initializeDatabase()
  const result = await connection.run("SELECT * FROM tasks;")
  const tasks = await result.getRowObjectsJson()
  return c.json({ success: true, tasks }, 200)
})

// GET /tasks/:id - 特定タスク取得
app.get('/tasks/:id', async (c) => {
  const id = c.req.param('id')
  console.log('GET /tasks/:id', { id })
  const connection = await initializeDatabase()
  const stmt = await connection.prepare("SELECT * FROM tasks WHERE id = $1;")
  stmt.bindVarchar(1, id)
  const result = await stmt.run()
  const rows = await result.getRowObjectsJson()

  if (rows.length === 0) {
    return c.json({ success: false, error: 'Task not found' }, 404)
  }

  return c.json({ success: true, task: rows[0] as Task }, 200)
})

// POST /tasks - タスク作成
app.post('/tasks', async (c) => {
  const body = (await c.req.json()) as Partial<Task>
  console.log('POST /tasks', body)

  const now = Math.floor(Date.now() / 1000)

  const task: Task = {
    id: nanoid(),
    title: body.title ?? '',
    status: (body.status as Task['status']) ?? 'todo',
    due: body.due ?? null,
    created_at: now,
    updated_at: now,
  }

  const connection = await initializeDatabase()
  const stmt = await connection.prepare("INSERT INTO tasks VALUES ($1, $2, $3, $4, $5, $6);")
  stmt.bindVarchar(1, task.id)
  stmt.bindVarchar(2, task.title)
  stmt.bindVarchar(3, task.status)
  if (task.due === null) {
    stmt.bindNull(4)
  } else {
    stmt.bindInteger(4, task.due)
  }
  stmt.bindInteger(5, task.created_at)
  stmt.bindInteger(6, task.updated_at)
  await stmt.run()

  await saveToS3()

  return c.json({ success: true, task }, 200)
})

// PUT /tasks/:id - タスク更新
app.put('/tasks/:id', async (c) => {
  const id = c.req.param('id')
  const body = (await c.req.json()) as Partial<Task>
  console.log('PUT /tasks/:id', { id, ...body })

  const connection = await initializeDatabase()

  // タスクが存在するか確認
  const checkStmt = await connection.prepare("SELECT * FROM tasks WHERE id = $1;")
  checkStmt.bindVarchar(1, id)
  const checkResult = await checkStmt.run()
  const existingTasks = await checkResult.getRowObjectsJson()
  if (existingTasks.length === 0) {
    return c.json({ success: false, error: 'Task not found' }, 404)
  }

  const now = Math.floor(Date.now() / 1000)

  const updateFields: { key: keyof Task; value: Task[keyof Task]; bind: 'varchar' | 'integer' }[] = []
  if (body.title !== undefined) {
    updateFields.push({ key: 'title', value: body.title, bind: 'varchar' })
  }
  if (body.status !== undefined) {
    updateFields.push({ key: 'status', value: body.status, bind: 'varchar' })
  }
  if (body.due !== undefined) {
    updateFields.push({ key: 'due', value: body.due, bind: 'integer' })
  }

  const updates = [...updateFields.map((field, i) => `${String(field.key)} = $${i + 1}`), `updated_at = $${updateFields.length + 1}`]

  // メモリ内テーブルを直接 UPDATE
  const updateStmt = await connection.prepare(`UPDATE tasks SET ${updates.join(', ')} WHERE id = $${updateFields.length + 2};`)
  updateFields.forEach((field, i) => {
    if (field.bind === 'varchar') {
      updateStmt.bindVarchar(i + 1, field.value as string)
    } else {
      const value = field.value as number | null
      if (value === null) {
        updateStmt.bindNull(i + 1)
      } else {
        updateStmt.bindInteger(i + 1, value)
      }
    }
  })
  updateStmt.bindInteger(updateFields.length + 1, now)
  updateStmt.bindVarchar(updateFields.length + 2, id)
  await updateStmt.run()

  await saveToS3()

  // 更新後のタスクを取得
  const selectStmt = await connection.prepare("SELECT * FROM tasks WHERE id = $1;")
  selectStmt.bindVarchar(1, id)
  const result = await selectStmt.run()
  const updated = await result.getRowObjectsJson()

  if (updated.length === 0) {
    return c.json({ success: false, error: 'Task not found' }, 404)
  }

  return c.json({ success: true, task: updated[0] as Task }, 200)
})

// DELETE /tasks/:id - タスク削除
app.delete('/tasks/:id', async (c) => {
  const id = c.req.param('id')
  console.log('DELETE /tasks/:id', { id })

  const connection = await initializeDatabase()

  // タスクが存在するか確認
  const checkStmt = await connection.prepare("SELECT * FROM tasks WHERE id = $1;")
  checkStmt.bindVarchar(1, id)
  const checkResult = await checkStmt.run()
  const existingTasks = await checkResult.getRowObjectsJson()
  if (existingTasks.length === 0) {
    return c.json({ success: false, error: 'Task not found' }, 404)
  }

  // メモリ内テーブルから直接 DELETE
  const deleteStmt = await connection.prepare("DELETE FROM tasks WHERE id = $1;")
  deleteStmt.bindVarchar(1, id)
  await deleteStmt.run()

  await saveToS3()

  return c.json({ success: true }, 200)
})

// アプリ起動
await initializeDatabase()

serve(
  {
    fetch: app.fetch,
    port: 3003,
  },
  (info) => {
    console.log(`Server is running on http://localhost:${info.port}`)
  }
)
