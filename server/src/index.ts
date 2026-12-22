import bodyParser from "body-parser";
import compression from "compression";
import express from "express";
import helmet from "helmet";
import morgan from "morgan";
import cors from "cors";
import _ from "underscore";

import fs from "fs";
import path from "path";
import tmp from "tmp";

import { name, version } from "../package.json";
import config from "./config";
import * as parser from "../../dependencies/modelica-json/lib/parser";
import {
  checkPayload,
  writeControlSequenceDocument,
  SequenceData,
} from "./sequence";

const app = express();

// Apply global middleware
app.use(helmet());
app.use(compression());
app.use(bodyParser.json());
app.use(express.static("public"));
app.use(cors());

const logMode = config.NODE_ENV == "development" ? "dev" : "combined";
const allowedOrigins = config.FE_ORIGIN_URL.split(',');
app.use(morgan(logMode));

// Simplified JSON of the templates, generated when building the image,
// so that the classes they use are not parsed again for each request
const templateJsonPath = `${config.MODELICA_DEPENDENCIES}/template-json`;

/**
 * Calls 'fn' with a new temporary directory, removed when 'fn' returns or throws,
 * so that the files of a request do not outlive it.
 */
function withTempDir<T>(fn: (dirPath: string) => T): T {
  const dir = tmp.dirSync({ unsafeCleanup: true });
  try {
    return fn(dir.name);
  } finally {
    dir.removeCallback();
  }
}

// accept json in body, hand off to service
app.get("/", (req, res) => {
  const appSignature = `${name}@${version}`;
  res.send(appSignature);
});

app.post("/api/jsontomodelica", async (req, res) => {
  const jsonToConvert = req.body;
  const modelica = withTempDir((dirPath) => {
    const jsonFile = path.join(dirPath, "input.json");
    fs.writeFileSync(jsonFile, JSON.stringify(jsonToConvert));
    return parser.convertToModelica(jsonFile, dirPath);
  });
  res.send(modelica);
});

app.post("/api/modelicatojson", async (req, res) => {
  const request = req.body;
  const { format, modelica, parseMode } = request;
  const prettyPrint = false; // format json

  let response: any;

  try {
    response = withTempDir((dirPath) => {
      // A class stored in a file needs the '.mo' extension (MLS 3.7 §13.4)
      const modelicaFile = path.join(dirPath, "input.mo");
      fs.writeFileSync(modelicaFile, modelica);
      const jsons = parser.getJsons([modelicaFile], {
        outputFormat: format,
        directory: dirPath,
        cacheDirectories: [templateJsonPath],
        prettyPrint,
      });
      return jsons[0];
    });
  } catch (error) {
    // TODO: put in a proper error response
    response = error;
  }

  res.send(response);
});

app.post("/api/sequence", async (req, res) => {
  // The Control Sequence Input consists of mock data at the moment.
  // Please note that this is a very naive data format.
  // The shape of this object will most likely need to be modified and massaged when we work with real data.
  const sequenceData: SequenceData = req.body;
  const origin: string = req.headers.origin || '';
  if (allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }

  const payloadError = checkPayload(sequenceData);
  if (payloadError) {
    res.status(400).send(payloadError);
    return;
  }

  try {
    const { file, filePath } = await writeControlSequenceDocument(sequenceData);
    res.send(file);
    res.on('finish', () => {
      fs.unlinkSync(filePath);
    });
  } catch (error) {
    console.error(error);
    res.send(error);
  }
});

app.listen(config.PORT, () => {
  console.log(`Listening on port ${config.PORT}`);
});
