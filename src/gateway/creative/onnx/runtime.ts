import path from 'node:path';
import type * as Ort from 'onnxruntime-node';
import { isPublicDistributionBuild, resolvePrometheusRoot } from '../../../runtime/distribution';

// The regular dependency no longer ships darwin-x64. Only source/CLI on
// Intel macOS needs the separate tree. Public apps stage the matching pair
// at the normal module path before signing, with no runtime downloads.
const intelSource = process.platform === 'darwin' && process.arch === 'x64' && !isPublicDistributionBuild();
const runtime: typeof Ort = intelSource
  ? require(path.join(resolvePrometheusRoot(), 'scripts/intel-mac-onnx/node_modules/onnxruntime-node'))
  : require('onnxruntime-node');

export type Tensor = Ort.Tensor;
export type InferenceSession = Ort.InferenceSession;
export const { Tensor, InferenceSession } = runtime;
