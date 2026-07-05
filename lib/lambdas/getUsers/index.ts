import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import { Client } from "pg";

const sm = new SecretsManagerClient({});
let cachedClient: Client | null = null;

async function getClient(): Promise<Client> {
  if (cachedClient) return cachedClient;

  const { SecretString } = await sm.send(
    new GetSecretValueCommand({ SecretId: process.env.DB_SECRET_ARN }),
  );
  const { username, password } = JSON.parse(SecretString!);

  cachedClient = new Client({
    host: process.env.DB_HOST,
    port: 5432,
    database: process.env.DB_NAME,
    user: username,
    password,
    ssl: { rejectUnauthorized: false },
  });
  await cachedClient.connect();
  return cachedClient;
}

export const handler = async (
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> => {
  const client = await getClient();

  const result = await client.query(
    `SELECT id, name, email, created_at
     FROM users
     ORDER BY created_at DESC`,
  );

  return {
    statusCode: 200,
    body: JSON.stringify(result.rows),
  };
};
