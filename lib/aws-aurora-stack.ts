import * as cdk from "aws-cdk-lib/core";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as rds from "aws-cdk-lib/aws-rds";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as nodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";
import * as fs from "fs";
import * as path from "path";

interface AwsAuroraStackProps extends cdk.StackProps {
  stage?: string;
}

export class AwsAuroraStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: AwsAuroraStackProps) {
    super(scope, id, props);

    const stage = props?.stage ?? "dev";

    // ─── VPC ────────────────────────────────────────────────────────────────
    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        { name: "Public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        {
          name: "Private",
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: 24,
        },
      ],
    });

    // ─── SECURITY GROUPS ────────────────────────────────────────────────────
    const lambdaSg = new ec2.SecurityGroup(this, "LambdaSG", {
      vpc,
      description: "Lambda functions",
    });

    const auroraSg = new ec2.SecurityGroup(this, "AuroraSG", {
      vpc,
      description: "Aurora cluster",
    });

    auroraSg.addIngressRule(lambdaSg, ec2.Port.tcp(5432), "Lambda to Aurora");

    const bastionSg = new ec2.SecurityGroup(this, "BastionSG", {
      vpc,
      description: "Bastion host",
    });

    bastionSg.addIngressRule(
      ec2.Peer.ipv4("your-ip-allowlist-here/32"),
      ec2.Port.tcp(22),
      "SSH from my IP",
    );

    auroraSg.addIngressRule(bastionSg, ec2.Port.tcp(5432), "Bastion to Aurora");

    // ─── KEY PAIR ────────────────────────────────────────────────────────────
    // Generate once locally before deploying:
    //   ssh-keygen -t rsa -b 4096 -f bastion-key -N ""
    // Add bastion-key to .gitignore — only commit bastion-key.pub.
    const keyPair = new ec2.KeyPair(this, "BastionKeyPair", {
      keyPairName: `bastion-key-${stage}`,
      publicKeyMaterial: fs.readFileSync("bastion-key.pub", "utf8").trim(),
    });

    // ─── BASTION ────────────────────────────────────────────────────────────
    // BastionHostLinux does not expose a keyPair prop directly.
    // We use a CFN escape hatch to attach the key pair to the underlying instance.
    const bastion = new ec2.BastionHostLinux(this, "Bastion", {
      vpc,
      subnetSelection: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: bastionSg,
    });

    const cfnInstance = bastion.instance.node.defaultChild as ec2.CfnInstance;
    cfnInstance.keyName = keyPair.keyPairName;

    // ─── SECRETS ─────────────────────────────────────────────────────────────
    // Both secrets must be created manually in the AWS console before deploying.
    //
    // 1. DB credentials
    //    Name: "appdb/credentials/<stage>"  e.g. "appdb/credentials/dev"
    //    JSON: { "username": "postgres", "password": "..." }
    const dbSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      "DbSecret",
      `appdb/credentials/${stage}`,
    );

    // 2. API key (plain text secret, no JSON needed)
    //    Name: "appdb/api-key/<stage>"  e.g. "appdb/api-key/dev"
    //    Value: any string you want callers to send in the x-api-key header
    const apiKeySecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      "ApiKeySecret",
      `appdb/api-key/${stage}`,
    );

    // ─── AURORA ─────────────────────────────────────────────────────────────
    const cluster = new rds.DatabaseCluster(this, "AuroraCluster", {
      engine: rds.DatabaseClusterEngine.auroraPostgres({
        version: rds.AuroraPostgresEngineVersion.VER_17_9,
      }),
      serverlessV2MinCapacity: 0.5,
      serverlessV2MaxCapacity: 2,
      writer: rds.ClusterInstance.serverlessV2("writer"),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [auroraSg],
      defaultDatabaseName: "appdb",
      removalPolicy:
        stage === "prod" ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      credentials: rds.Credentials.fromSecret(dbSecret),
    });

    // ─── LAMBDA COMMON CONFIG ────────────────────────────────────────────────
    const commonLambdaProps: Partial<nodejs.NodejsFunctionProps> = {
      runtime: lambda.Runtime.NODEJS_24_X,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSg],
      timeout: cdk.Duration.seconds(29),
      environment: {
        DB_HOST: cluster.clusterEndpoint.hostname,
        DB_SECRET_ARN: dbSecret.secretArn,
        DB_NAME: "appdb",
        STAGE: stage,
      },
    };

    const writeFn = new nodejs.NodejsFunction(this, "WriteUser", {
      ...commonLambdaProps,
      entry: "lib/lambdas/writeUser/index.ts",
    });

    const readFn = new nodejs.NodejsFunction(this, "ReadUsers", {
      ...commonLambdaProps,
      entry: "lib/lambdas/getUsers/index.ts",
    });

    const authFn = new nodejs.NodejsFunction(this, "Authorizer", {
      runtime: lambda.Runtime.NODEJS_20_X,
      entry: "lib/lambdas/authorizer/index.ts",
      environment: {
        API_KEY_SECRET_ARN: apiKeySecret.secretArn,
        STAGE: stage,
      },
    });

    dbSecret.grantRead(writeFn);
    dbSecret.grantRead(readFn);
    apiKeySecret.grantRead(authFn);

    // ─── MIGRATOR LAMBDA ─────────────────────────────────────────────────────
    // Java Lambda — builds via Docker on cdk deploy, no local Maven/Java needed.
    // CDK mounts the entire project at /asset-input inside the build container.
    // We copy db/migrations into the JAR's migrations/ directory after building
    // so Flyway finds them at filesystem:/var/task/migrations at runtime.
    const migratorFn = new lambda.Function(this, "Migrator", {
      runtime: lambda.Runtime.JAVA_21,
      handler: "migrator.Handler",
      // Mount the project root so both lib/lambdas/migrator and db/migrations
      // are accessible inside the container at /asset-input
      code: lambda.Code.fromAsset(path.join(__dirname, "../"), {
        bundling: {
          image: lambda.Runtime.JAVA_21.bundlingImage,
          command: [
            "bash", "-c",
            [
              // Build the fat JAR from the migrator subdirectory
              "cd /asset-input/lib/lambdas/migrator && mvn clean package -q -DskipTests --no-transfer-progress",
              // Unpack the JAR, inject migrations, repack
              "mkdir -p /tmp/jar-contents",
              "cd /tmp/jar-contents && jar -xf /asset-input/lib/lambdas/migrator/target/migrator-1.0.jar",
              "mkdir -p /tmp/jar-contents/migrations",
              "cp /asset-input/db/migrations/*.sql /tmp/jar-contents/migrations/",
              "cd /tmp/jar-contents && jar -cfM /asset-output/migrator-1.0.jar .",
            ].join(" && "),
          ],
          volumes: [{
            hostPath: `${process.env.HOME}/.m2`,
            containerPath: "/root/.m2",
          }],
          user: "root",
        },
      }),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSg],
      timeout: cdk.Duration.minutes(2),
      memorySize: 512,
      environment: {
        DB_HOST: cluster.clusterEndpoint.hostname,
        DB_SECRET_ARN: dbSecret.secretArn,
        DB_NAME: "appdb",
        STAGE: stage,
      },
    });

    dbSecret.grantRead(migratorFn);

    // ─── API GATEWAY ─────────────────────────────────────────────────────────
    const api = new apigw.RestApi(this, "UsersApi", {
      restApiName: `Users API (${stage})`,
      defaultCorsPreflightOptions: {
        allowOrigins: apigw.Cors.ALL_ORIGINS,
      },
    });

    const authorizer = new apigw.RequestAuthorizer(this, "ApiKeyAuthorizer", {
      handler: authFn,
      identitySources: [apigw.IdentitySource.header("x-api-key")],
      resultsCacheTtl: cdk.Duration.seconds(0),
    });

    const users = api.root.addResource("users");
    users.addMethod("POST", new apigw.LambdaIntegration(writeFn), {
      authorizer,
    });
    users.addMethod("GET", new apigw.LambdaIntegration(readFn), { authorizer });

    const migrate = api.root.addResource("migrate");
    migrate.addMethod("POST", new apigw.LambdaIntegration(migratorFn), { authorizer });

    // ─── OUTPUTS ─────────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, "ApiUrl", {
      value: api.url,
      description: "API Gateway base URL",
    });

    new cdk.CfnOutput(this, "BastionPublicIp", {
      value: bastion.instancePublicIp,
      description: "SSH to this IP, then tunnel to Aurora",
    });

    new cdk.CfnOutput(this, "AuroraEndpoint", {
      value: cluster.clusterEndpoint.hostname,
      description: "Use this as the DB host in DataGrip (via tunnel)",
    });

    new cdk.CfnOutput(this, "DbSecretArn", {
      value: dbSecret.secretArn,
      description: "Retrieve DB credentials from Secrets Manager",
    });
  }
}