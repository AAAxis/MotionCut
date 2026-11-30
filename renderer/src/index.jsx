import { Composition, registerRoot } from 'remotion';
import { Explainer, FPS, HEIGHT, WIDTH } from './Explainer.jsx';
import { samplePlan } from './sample.js';

// Total length comes from the plan (plan.seconds), so one composition fits 4, 8 and 12 s.
const Root = () => (
  <Composition
    id="Explainer"
    component={Explainer}
    width={WIDTH}
    height={HEIGHT}
    fps={FPS}
    durationInFrames={samplePlan.seconds * FPS}
    defaultProps={{ plan: samplePlan }}
    calculateMetadata={({ props }) => ({
      durationInFrames: Math.max(1, Math.round((props.plan?.seconds || 8) * FPS)),
    })}
  />
);

registerRoot(Root);
