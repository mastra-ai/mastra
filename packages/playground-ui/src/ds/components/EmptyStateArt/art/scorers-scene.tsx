import type { SceneProps } from './scene-style';
import './scorers-scene.css';

export function ScorersScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="12.6" cy="15.1" r="37.7">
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
          d="M-18.6,6C-19.5,3.9 -12.6,2.9 -9.5,1.4C-6.5,-0.2 -2.5,-2.7 -0.4,-3.3C1.7,-3.9 1.8,-2.6 2.9,-2.3C4,-2 2,-3.3 6.2,-1.4C10.5,0.6 21.1,5.9 28.4,9.6C35.7,13.3 47.8,18 49.9,20.6C51.9,23.3 43.9,23.7 40.8,25.3C37.8,26.8 33.6,29.3 31.7,30C29.8,30.7 30.2,29.6 29.4,29.4C28.6,29.2 28,29 27.1,28.8C26.1,28.5 24.9,28.2 23.7,27.8C22.6,27.5 21.8,27.4 20.4,26.9C19,26.4 17.2,25.4 15.5,24.6C13.9,23.9 13.8,24 10.6,22.2C7.3,20.4 0.7,16.6 -4.1,13.9C-9,11.2 -17.7,8.1 -18.6,6Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M-4.7,3.1A2 1 0 0 1 -0.7,3.1L-0.7,4.9A2 1 0 0 1 -4.7,4.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="-2.7"
        cy="3.1"
        rx="2"
        ry="1"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M25.4,18.1A2 1 0 0 1 29.4,18.1L29.4,19.9A2 1 0 0 1 25.4,19.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="27.4"
        cy="18.1"
        rx="2"
        ry="1"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-12.4,-31.6Q-12.4,-33.8 -10.4,-34.8L-2,-39Q0,-40 2,-39L35.2,-22.4Q37.1,-21.4 37.1,-19.2L37.1,14.6Q37.1,16.8 35.2,17.8L26.7,22Q24.8,23 22.8,22L-10.4,5.4Q-12.4,4.4 -12.4,2.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M35.4,-20.6L26.5,-16.1Q24.8,-15.2 23,-16.1L-10.6,-32.9"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-9.7,-0.3Q-9.7,1.3 -8.3,2L20.7,16.5Q22.1,17.2 22.1,15.6L22.1,-11.2Q22.1,-12.8 20.7,-13.5L-8.3,-28Q-9.7,-28.7 -9.7,-27.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-8.3,-1.6Q-8.3,0 -6.9,0.7L19.3,13.8Q20.7,14.5 20.7,12.9L20.7,-9.9Q20.7,-11.5 19.3,-12.2L-6.9,-25.3Q-8.3,-26 -8.3,-24.4Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle cx="-8.9" cy="0.5" r="0.45" fill="var(--line)" />
      <circle cx="21.3" cy="15.7" r="0.45" fill="var(--line)" />
      <circle cx="-8.9" cy="-27.2" r="0.45" fill="var(--line)" />
      <circle cx="21.3" cy="-12.1" r="0.45" fill="var(--line)" />
      <path
        d="M16.6,16.7Q16.6,16.2 17.1,16L17.2,15.9Q17.7,15.7 18.1,15.9L20.8,17.3Q21.2,17.5 21.2,18L21.2,19.5Q21.2,20 20.8,20.2L20.6,20.3Q20.2,20.5 19.7,20.3L17.1,19Q16.6,18.7 16.6,18.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g transform="matrix(0.884,0.442,0,1.25,6.2,4.2)">
        <path
          d="M-11.6,-3.1L-13.9,-3.7M-11.3,-6.5L-12.5,-7.2M-8.5,-8.5L-10.2,-10.2M-6.5,-11.3L-7.2,-12.5M-3.1,-11.6L-3.7,-13.9M0,-13L0,-14.4M3.1,-11.6L3.7,-13.9M6.5,-11.3L7.2,-12.5M8.5,-8.5L10.2,-10.2M11.3,-6.5L12.5,-7.2M11.6,-3.1L13.9,-3.7"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M-14.9,-4A15.4 15.4 0 0 1 14.9,-4"
          fill="none"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M11.8,-9.9A15.4 15.4 0 0 1 14.9,-4M12.7,-10.7A16.6 16.6 0 0 1 16,-4.3"
          fill="none"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M5.3,-14.5L6,-16.4"
          fill="none"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <g className="okonly">
          <g className="fx gn-ok">
            <g className="acc">
              <path
                d="M-2.5,0L13.4,0"
                fill="none"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
            <circle
              r="1.8"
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
          <g className="fx gn-fail">
            <g className="acc">
              <path
                d="M-2.5,0L13.4,0"
                fill="none"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
            <circle
              r="1.8"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
      </g>
      <g className="fail">
        <g className="fx fx-gn-hit">
          <g className="acc">
            <path
              d="M21.1,0.6L24.5,1.1M19.9,2.3L23.6,6.3M17.6,3L17.5,5.9M15.4,2.2L11.4,6M14.2,0.4L10.8,0.8M14.7,-1.6L9.6,-4.2M16.6,-2.9L15.5,-5.7M19,-2.8L21.2,-7.5M20.8,-1.5L23.8,-2.9"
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
      <path
        d="M-7.1,-31.2Q-7.1,-31.8 -6.5,-32L-5.8,-32.4Q-5.3,-32.7 -4.8,-32.4L18.9,-20.6Q19.4,-20.3 19.4,-19.7L19.4,-19.4Q19.4,-18.8 18.9,-18.5L18.2,-18.2Q17.7,-17.9 17.1,-18.2L-6.5,-30Q-7.1,-30.3 -7.1,-30.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </>
  );
}
