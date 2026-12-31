import type { SceneProps } from './scene-style';
import './browsers-scene.css';

export function BrowsersScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="19.9" cy="12.2" r="24.1">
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
          d="M2.6,10.5C2.1,9.1 7.1,8.2 9.4,7C11.8,5.8 14.7,3.8 16.5,3.3C18.2,2.9 18.7,3.9 19.8,4.2C21,4.6 21,4.1 23.3,5.2C25.6,6.3 30.4,8.8 33.8,10.6C37.2,12.4 43.2,14.3 43.7,15.8C44.2,17.2 39.1,18.1 36.8,19.4C34.5,20.6 31.6,22.6 29.8,23C28.1,23.5 27.6,22.4 26.4,22.1C25.3,21.8 25.3,22.2 23,21.1C20.6,20 15.9,17.5 12.5,15.7C9.1,13.9 3.1,12 2.6,10.5Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M14.1,6.2Q14.1,4 15.8,3.2L16.1,3Q17.7,2.2 19.6,3.2L22.8,4.8Q24.8,5.8 24.8,8L24.8,11.1Q24.8,13.3 23.1,14.1L22.8,14.2Q21.2,15 19.2,14L16.1,12.5Q14.1,11.5 14.1,9.3Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M8.8,9.2Q8.8,8.1 10.3,7.4L15.4,4.8Q16.8,4.1 18.2,4.8L29.5,10.5Q30.9,11.2 30.9,12.3L30.9,12.6Q30.9,13.7 29.5,14.4L24.4,17Q23,17.7 21.6,17L10.3,11.3Q8.8,10.6 8.8,9.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-4.4,-50.6Q-4.4,-52.8 -2.5,-53.8L-2,-54Q0,-55 2,-54L42.2,-33.9Q44.2,-32.9 44.2,-30.7L44.2,12.4Q44.2,14.6 42.2,15.6L41.7,15.8Q39.8,16.8 37.8,15.8L-2.5,-4.3Q-4.4,-5.3 -4.4,-7.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M42.4,-32L41.5,-31.6Q39.8,-30.7 38,-31.6L-2.7,-51.9"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-2.7,-43.2L38,-22.8"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle cx="-0.9" cy="-46.6" r="0.8" fill="var(--line)" />
      <circle cx="1.8" cy="-45.3" r="0.8" fill="var(--line)" />
      <circle cx="4.4" cy="-44" r="0.8" fill="var(--line)" />
      <path
        d="M8,-41.7Q8,-40.1 9.4,-39.4L34.8,-26.7Q36.2,-26 36.2,-27.6L36.2,-28.4Q36.2,-30 34.8,-30.7L9.4,-43.4Q8,-44.1 8,-42.5Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-1.8,-9.3Q-1.8,-7.7 -0.3,-7L35.7,11Q37.1,11.7 37.1,10.1L37.1,-19.2Q37.1,-20.8 35.7,-21.5L-0.3,-39.5Q-1.8,-40.2 -1.8,-38.6Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M1.8,-33.4L18.6,-25M1.8,-29.7L13.3,-23.9M1.8,-25.9L15.9,-18.9"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M22,-2.3Q22,-0.7 23.4,0L33,4.7Q34.4,5.5 34.4,3.9L34.4,0.8Q34.4,-0.8 33,-1.5L23.4,-6.3Q22,-7 22,-5.4Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g className="okonly">
        <g className="fx fx-br-lamp">
          <g className="acc">
            <path
              d="M33.5,-29.1Q33.5,-28 34.3,-27.6L34.5,-27.5Q35.3,-27.1 35.3,-28.2L35.3,-28.5Q35.3,-29.6 34.5,-30L34.3,-30.1Q33.5,-30.5 33.5,-29.4Z"
              fill="var(--line)"
              stroke="none"
            />
          </g>
        </g>
        <g className="fx fx-br-press">
          <g className="acc">
            <path
              d="M22,-2.3Q22,-0.7 23.4,0L33,4.7Q34.4,5.5 34.4,3.9L34.4,0.8Q34.4,-0.8 33,-1.5L23.4,-6.3Q22,-7 22,-5.4Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-br-cursor">
          <path
            d="M-4.6,2.3L-4.6,10.3L-2.6,8.5L-1,11.7L0.4,11L-1.2,7.9L1.4,7.9Z"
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
        <g className="fx fx-br-cursor2">
          <path
            d="M-4.6,2.3L-4.6,10.3L-2.6,8.5L-1,11.7L0.4,11L-1.2,7.9L1.4,7.9Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
        <g className="fx fx-br-crack">
          <g className="acc">
            <path
              d="M28.2,-3.9L24.7,-11.9L27.3,-15.6L22,-25.7"
              fill="none"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M24.7,-11.9L19.4,-12.1"
              fill="none"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-br-hit">
          <g className="acc">
            <path
              d="M31.7,-0.8L35.1,-0.3M30.5,0.9L34.2,4.9M28.2,1.6L28.1,4.5M26,0.8L22,4.6M24.8,-1L21.4,-0.6M25.3,-3L20.2,-5.7M27.2,-4.3L26.1,-7.1M29.6,-4.2L31.8,-9M31.4,-2.9L34.4,-4.3"
              fill="none"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
      </g>
    </>
  );
}
