import type { SceneProps } from './scene-style';
import './schedules-scene.css';

export function SchedulesScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="19" cy="10.8" r="36.3">
          <stop offset=".2" stopColor="#fff" />
          <stop offset=".9" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}-gm0`} maskUnits="userSpaceOnUse" x="-400" y="-400" width="800" height="800">
          <rect x="-400" y="-400" width="800" height="800" fill={`url(#${id}-gg0)`} />
        </mask>
      </defs>
      <g className="ground">
        <path
          mask={`url(#${id}-gm0)`}
          d="M-8.9,1.1C-12,-1.2 -6.1,-0.3 -4.7,-1C-3.3,-1.7 -1.7,-3 -0.5,-3.2C0.7,-3.4 1.7,-2.5 2.8,-2.2C3.9,-1.9 1.5,-3.3 6,-1.2C10.6,0.9 22.4,6.7 30.3,10.7C38.1,14.6 50.2,20.2 53.4,22.5C56.5,24.9 50.6,24 49.2,24.7C47.8,25.4 46.3,26.6 45,26.8C43.8,27 42.8,26.2 41.7,25.8C40.7,25.5 43.1,27 38.5,24.9C33.9,22.7 22.2,16.9 14.3,13C6.4,9 -5.7,3.5 -8.9,1.1Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M16.2,-15.6Q15,-17.5 15.6,-17.8L15.7,-17.8Q16.3,-18.1 18.2,-17.1L24.9,-13.8Q26.9,-12.8 28,-10.9L37.2,4.6Q38.4,6.5 37.8,6.7L37.7,6.8Q37.1,7.1 35.2,6.1L28.5,2.8Q26.5,1.8 25.4,-0.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-2.7,-41.7Q-2.7,-43.7 -1.4,-44.3L-1.2,-44.4Q0,-45 1.8,-44.1L38.9,-25.6Q40.7,-24.7 40.7,-22.7L40.7,18.3Q40.7,20.3 39.5,20.9L39.2,21.1Q38,21.7 36.2,20.8L-0.9,2.2Q-2.7,1.3 -2.7,-0.7Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M38.9,-23.8L39.8,-24.2Q38,-23.3 36.2,-24.2L-0.9,-42.8"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-0.9,-1.9Q-0.9,-0.3 0.5,0.4L34.8,17.6Q36.2,18.3 36.2,16.7L36.2,-20.1Q36.2,-21.7 34.8,-22.4L0.5,-39.6Q-0.9,-40.3 -0.9,-38.7Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-0.9,-34.8L36.2,-16.2M8.8,4.6L8.8,-29.9M18.1,9.2L18.1,-25.3M27.4,13.9L27.4,-20.6M-0.9,-29L36.2,-10.5M-0.9,-24L36.2,-5.5M-0.9,-19L36.2,-0.5M-0.9,-14L36.2,4.5M-0.9,-9L36.2,9.5M-0.9,-4L36.2,14.5M2.2,-36.2L5.7,-34.5M11.5,-31.6L15,-29.8M20.8,-27L24.3,-25.2M30.1,-22.3L33.6,-20.6"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M0.2,-20.3Q0.2,-18.7 1.7,-18L6.5,-15.6Q7.9,-14.9 7.9,-16.5L7.9,-22.5Q7.9,-24.1 6.5,-24.9L1.7,-27.3Q0.2,-28 0.2,-26.4Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M1.3,-25.8L5.6,-23.7"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M9.5,-5.7Q9.5,-4.1 10.9,-3.4L15.8,-1Q17.2,-0.2 17.2,-1.8L17.2,-2.9Q17.2,-4.5 15.8,-5.2L10.9,-7.6Q9.5,-8.3 9.5,-6.7Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M10.6,-6.2L14.9,-4"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M28.1,-1.4Q28.1,0.2 29.5,0.9L34.3,3.3Q35.8,4 35.8,2.4L35.8,-3.6Q35.8,-5.2 34.3,-5.9L29.5,-8.3Q28.1,-9.1 28.1,-7.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M29.1,-6.9L33.5,-4.7"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M18.8,4Q18.8,5.6 20.2,6.3L25,8.7Q26.5,9.4 26.5,7.8L26.5,6.7Q26.5,5.1 25,4.4L20.2,2Q18.8,1.3 18.8,2.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M19.8,3.5L24.2,5.6"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g className="okonly">
        <g className="fx fx-sc-s1">
          <g className="acc">
            <path
              d="M18.8,-16Q18.8,-14.4 20.2,-13.7L25,-11.3Q26.5,-10.6 26.5,-12.2L26.5,-13.3Q26.5,-14.9 25,-15.6L20.2,-18Q18.8,-18.7 18.8,-17.1Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M19.8,-16.5L24.2,-14.4"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-s2">
          <g className="acc">
            <path
              d="M18.8,-11Q18.8,-9.4 20.2,-8.7L25,-6.3Q26.5,-5.6 26.5,-7.2L26.5,-13.3Q26.5,-14.9 25,-15.6L20.2,-18Q18.8,-18.7 18.8,-17.1Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M19.8,-16.5L24.2,-14.4"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-s3">
          <g className="acc">
            <path
              d="M18.8,-6Q18.8,-4.4 20.2,-3.7L25,-1.3Q26.5,-0.6 26.5,-2.2L26.5,-13.3Q26.5,-14.9 25,-15.6L20.2,-18Q18.8,-18.7 18.8,-17.1Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M19.8,-16.5L24.2,-14.4"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-cur">
          <path
            d="M-2.9,1.5L-2.9,9.5L-0.9,7.7L0.7,10.9L2.1,10.2L0.5,7.1L3.1,7.1Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </g>
      <g className="fail">
        <g className="fx fx-sc-f1">
          <g className="acc">
            <path
              d="M18.8,-16Q18.8,-14.4 20.2,-13.7L25,-11.3Q26.5,-10.6 26.5,-12.2L26.5,-13.3Q26.5,-14.9 25,-15.6L20.2,-18Q18.8,-18.7 18.8,-17.1Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M19.8,-16.5L24.2,-14.4"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-f2">
          <g className="acc">
            <path
              d="M18.8,-11Q18.8,-9.4 20.2,-8.7L25,-6.3Q26.5,-5.6 26.5,-7.2L26.5,-13.3Q26.5,-14.9 25,-15.6L20.2,-18Q18.8,-18.7 18.8,-17.1Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M19.8,-16.5L24.2,-14.4"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-f3">
          <g className="acc">
            <path
              d="M18.8,-6Q18.8,-4.4 20.2,-3.7L25,-1.3Q26.5,-0.6 26.5,-2.2L26.5,-13.3Q26.5,-14.9 25,-15.6L20.2,-18Q18.8,-18.7 18.8,-17.1Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M19.8,-16.5L24.2,-14.4"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-f4">
          <g className="acc">
            <path
              d="M18.8,-1Q18.8,0.6 20.2,1.3L25,3.7Q26.5,4.4 26.5,2.8L26.5,-13.3Q26.5,-14.9 25,-15.6L20.2,-18Q18.8,-18.7 18.8,-17.1Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M19.8,-16.5L24.2,-14.4"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-f5">
          <g className="acc">
            <path
              d="M18.8,-6Q18.8,-4.4 20.2,-3.7L25,-1.3Q26.5,-0.6 26.5,-2.2L26.5,-13.3Q26.5,-14.9 25,-15.6L20.2,-18Q18.8,-18.7 18.8,-17.1Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M19.8,-16.5L24.2,-14.4"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-f6">
          <g className="acc">
            <path
              d="M18.8,-11Q18.8,-9.4 20.2,-8.7L25,-6.3Q26.5,-5.6 26.5,-7.2L26.5,-13.3Q26.5,-14.9 25,-15.6L20.2,-18Q18.8,-18.7 18.8,-17.1Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M19.8,-16.5L24.2,-14.4"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-f7">
          <g className="acc">
            <path
              d="M18.8,-16Q18.8,-14.4 20.2,-13.7L25,-11.3Q26.5,-10.6 26.5,-12.2L26.5,-13.3Q26.5,-14.9 25,-15.6L20.2,-18Q18.8,-18.7 18.8,-17.1Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M19.8,-16.5L24.2,-14.4"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-hit">
          <g className="acc">
            <path
              d="M26.2,3.4L29.6,4M24.9,5.1L28.7,9.1M22.7,5.8L22.6,8.7M20.4,5L16.5,8.8M19.3,3.2L15.8,3.7M19.8,1.2L14.7,-1.4M21.7,-0.1L20.5,-2.9M24,0L26.2,-4.7M25.8,1.4L28.9,-0.1"
              fill="none"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-sc-cur2">
          <path
            d="M-2.9,1.5L-2.9,9.5L-0.9,7.7L0.7,10.9L2.1,10.2L0.5,7.1L3.1,7.1Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </g>
    </>
  );
}
