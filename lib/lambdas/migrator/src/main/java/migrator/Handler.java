package migrator;

import com.amazonaws.services.lambda.runtime.Context;
import com.amazonaws.services.lambda.runtime.RequestHandler;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.flywaydb.core.Flyway;
import org.flywaydb.core.api.output.MigrateResult;
import software.amazon.awssdk.services.secretsmanager.SecretsManagerClient;
import software.amazon.awssdk.services.secretsmanager.model.GetSecretValueRequest;

import java.util.Map;

public class Handler implements RequestHandler<Map<String, Object>, Map<String, Object>> {

    private static final SecretsManagerClient sm = SecretsManagerClient.create();
    private static final Gson gson = new Gson();

    @Override
    public Map<String, Object> handleRequest(Map<String, Object> event, Context context) {
        try {
            String secretJson = sm.getSecretValue(
                GetSecretValueRequest.builder()
                    .secretId(System.getenv("DB_SECRET_ARN"))
                    .build()
            ).secretString();

            JsonObject secret = JsonParser.parseString(secretJson).getAsJsonObject();
            String username = secret.get("username").getAsString();
            String password = secret.get("password").getAsString();
            String host     = System.getenv("DB_HOST");
            String dbName   = System.getenv("DB_NAME");

            String url = String.format("jdbc:postgresql://%s:5432/%s", host, dbName);

            context.getLogger().log("Running migrations against: " + host);

            try {
                Class.forName("org.postgresql.Driver");
            } catch (ClassNotFoundException e) {
                throw new RuntimeException("PostgreSQL driver not found on classpath", e);
            }

            Flyway flyway = Flyway.configure()
                .dataSource(url, username, password)
                .driver("org.postgresql.Driver")
                .locations("filesystem:/var/task/migrations")
                .schemas("public")
                .load();

            MigrateResult result = flyway.migrate();

            context.getLogger().log("Migrations executed: " + result.migrationsExecuted);

            String body = gson.toJson(Map.of(
                "migrationsExecuted", result.migrationsExecuted,
                "schemaVersion", result.targetSchemaVersion != null
                    ? result.targetSchemaVersion
                    : "up to date"
            ));

            return Map.of(
                "statusCode", 200,
                "headers", Map.of("Content-Type", "application/json"),
                "body", body
            );

        } catch (Exception e) {
            context.getLogger().log("Migration failed: " + e.getMessage());

            String body = gson.toJson(Map.of("error", e.getMessage()));

            return Map.of(
                "statusCode", 500,
                "headers", Map.of("Content-Type", "application/json"),
                "body", body
            );
        }
    }
}