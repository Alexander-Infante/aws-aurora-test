import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import { Client } from "pg";
import { uuidv7 } from "uuidv7";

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
  if (!event.body) {
    return {
      statusCode: 400,
      body: JSON.stringify({ message: "Request body is required" }),
    };
  }

  const { name, email } = JSON.parse(event.body);

  if (!name || !email) {
    return {
      statusCode: 400,
      body: JSON.stringify({ message: "name and email are required" }),
    };
  }

  const client = await getClient();
  const id = uuidv7();

  const result = await client.query(
    `INSERT INTO users (id, name, email)
     VALUES ($1, $2, $3)
     RETURNING id, name, email, created_at`,
    [id, name, email],
  );

  return {
    statusCode: 201,
    body: JSON.stringify(result.rows[0]),
  };
};
