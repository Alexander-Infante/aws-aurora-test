#!/usr/bin/env node
import * as cdk from "aws-cdk-lib/core";
import { AwsAuroraStack } from "../lib/aws-aurora-stack";

const app = new cdk.App();
new AwsAuroraStack(app, "AwsAuroraStack", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: "us-east-1",
  },
  description: "AWS Aurora Postgres Test",
  stage: "dev",
});
