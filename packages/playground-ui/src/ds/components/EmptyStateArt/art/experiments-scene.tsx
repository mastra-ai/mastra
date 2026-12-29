import type { SceneProps } from './scene-style';
import './experiments-scene.css';

export function ExperimentsScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="-5" cy="3.7" r="16.6">
          <stop offset=".2" stopColor="#fff" />
          <stop offset=".9" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}-gm0`} maskUnits="userSpaceOnUse" x="-400" y="-400" width="800" height="800">
          <rect x="-400" y="-400" width="800" height="800" fill={`url(#${id}-gg0)`} />
        </mask>
        <radialGradient id={`${id}-gg1`} gradientUnits="userSpaceOnUse" cx="33.3" cy="22.9" r="16.6">
          <stop offset=".2" stopColor="#fff" />
          <stop offset=".9" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}-gm1`} maskUnits="userSpaceOnUse" x="-400" y="-400" width="800" height="800">
          <rect x="-400" y="-400" width="800" height="800" fill={`url(#${id}-gg1)`} />
        </mask>
      </defs>
      <g className="ground">
        <path
          mask={`url(#${id}-gm0)`}
          d="M-15.1,4.4C-14.8,3.6 -11.5,2.5 -9.6,1.5C-7.7,0.4 -5.3,-1.3 -3.7,-1.6C-2.1,-2 -1.3,-1 -0.1,-0.6C1.1,-0.3 2.2,0 3.4,0.6C4.7,1.1 6.2,2.1 7.5,2.8C8.9,3.5 11.8,4.1 11.5,4.9C11.3,5.8 7.9,6.9 6,7.9C4.1,8.9 1.7,10.6 0.1,11C-1.4,11.3 -2.3,10.3 -3.5,10C-4.7,9.6 -5.7,9.3 -7,8.8C-8.3,8.2 -9.8,7.3 -11.1,6.5C-12.5,5.8 -15.4,5.3 -15.1,4.4Z"
          fill={`url(#${id}-gh)`}
        />
        <path
          mask={`url(#${id}-gm1)`}
          d="M23.3,23.6C23.5,22.7 26.9,21.6 28.8,20.6C30.7,19.6 33.1,17.9 34.7,17.5C36.2,17.2 37.1,18.2 38.3,18.6C39.5,18.9 40.5,19.2 41.8,19.8C43.1,20.3 44.5,21.3 45.9,22C47.2,22.7 50.1,23.3 49.9,24.1C49.6,25 46.3,26.1 44.4,27.1C42.5,28.1 40.1,29.8 38.5,30.2C36.9,30.5 36.1,29.5 34.9,29.2C33.7,28.8 32.6,28.5 31.4,28C30.1,27.4 28.6,26.4 27.3,25.7C25.9,25 23,24.4 23.3,23.6Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M-8.8,-18.8Q-8.8,-20 -7.8,-20.5L-4.6,-22.1Q-3.5,-22.6 -2.5,-22.1L-2.3,-22Q-1.2,-21.5 -1.2,-20.3L-1.2,1.7Q-1.2,2.9 -2.3,3.5L-5.5,5Q-6.5,5.6 -7.6,5L-7.8,4.9Q-8.8,4.4 -8.8,3.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-3,-20.6L-4.8,-19.7Q-6.5,-18.8 -8.3,-19.7L-7.1,-19.1"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-9.7,-0.2Q-9.7,-1.3 -8.5,-1.9L-1.3,-5.5Q0,-6.2 1.3,-5.5L36.8,12.2Q38,12.8 38,14L38,14.2Q38,15.3 36.8,16L29.5,19.6Q28.3,20.2 27,19.6L-8.5,1.8Q-9.7,1.2 -9.7,0.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="1.8"
        cy="-0.4"
        rx="3.5"
        ry="1.8"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-1.3,-14.2A3.1 1.6 0 0 1 4.9,-14.2L4.9,-0.9A3.1 1.6 0 0 1 -1.3,-0.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-1.4,-0.9C0,0.4 0.6,0.8 1.8,0.8C3,0.8 3.5,0.4 4.9,-0.9A3.1 1.6 0 0 1 -1.4,-0.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-0.6,-14.2A2.4 1.2 0 0 1 4.2,-14.2L4.2,-1.2A2.4 1.2 0 0 1 -0.6,-1.2Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-0.6,-14.2A2.4 1.2 0 0 0 4.2,-14.2"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="1.8"
        cy="-14.2"
        rx="2.4"
        ry="1.2"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="9.7"
        cy="3.6"
        rx="3.5"
        ry="1.8"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M6.6,-10.2A3.1 1.6 0 0 1 12.8,-10.2L12.8,3.1A3.1 1.6 0 0 1 6.6,3.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M6.6,3.1C8,4.4 8.5,4.8 9.7,4.8C10.9,4.8 11.4,4.4 12.8,3.1A3.1 1.6 0 0 1 6.6,3.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M7.3,-10.2A2.4 1.2 0 0 1 12.1,-10.2L12.1,2.8A2.4 1.2 0 0 1 7.3,2.8Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M7.3,-10.2A2.4 1.2 0 0 0 12.1,-10.2"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="9.7"
        cy="-10.2"
        rx="2.4"
        ry="1.2"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="17.7"
        cy="7.5"
        rx="3.5"
        ry="1.8"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M14.6,-6.2A3.1 1.6 0 0 1 20.8,-6.2L20.8,7A3.1 1.6 0 0 1 14.6,7Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M14.6,7C16,8.3 16.5,8.8 17.7,8.8C18.9,8.8 19.4,8.3 20.8,7A3.1 1.6 0 0 1 14.6,7Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="25.6"
        cy="11.5"
        rx="3.5"
        ry="1.8"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M22.5,-2.2A3.1 1.6 0 0 1 28.7,-2.2L28.7,11A3.1 1.6 0 0 1 22.5,11Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M22.5,11C23.9,12.3 24.4,12.8 25.6,12.8C26.8,12.8 27.4,12.3 28.8,11A3.1 1.6 0 0 1 22.5,11Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M23.2,-2.2A2.4 1.2 0 0 1 28,-2.2L28,10.8A2.4 1.2 0 0 1 23.2,10.8Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M23.2,-2.2A2.4 1.2 0 0 0 28,-2.2"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="25.6"
        cy="-2.2"
        rx="2.4"
        ry="1.2"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-9.7,-16.8Q-9.7,-18.2 -8.5,-18.8L-1.3,-22.4Q0,-23 1.3,-22.4L36.8,-4.7Q38,-4 38,-2.6L38,-2.3Q38,-0.9 36.8,-0.3L29.5,3.3Q28.3,3.9 27,3.3L-8.5,-14.4Q-9.7,-15.1 -9.7,-16.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M36.2,-3.2L30.1,-0.1Q28.3,0.8 26.5,-0.1L-8,-17.3"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="1.8"
        cy="-17.3"
        rx="3.5"
        ry="1.8"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="9.7"
        cy="-13.3"
        rx="3.5"
        ry="1.8"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="17.7"
        cy="-9.3"
        rx="3.5"
        ry="1.8"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="25.6"
        cy="-5.4"
        rx="3.5"
        ry="1.8"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-1.3,-35.4A3.1 1.6 0 0 1 4.9,-35.4L4.9,-17.3A3.1 1.6 0 0 1 -1.3,-17.3Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-0.6,-22.9A2.4 1.2 0 0 1 4.2,-22.9L4.2,-17.3A2.4 1.2 0 0 1 -0.6,-17.3Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-0.6,-22.9A2.4 1.2 0 0 0 4.2,-22.9"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="1.8"
        cy="-22.9"
        rx="2.4"
        ry="1.2"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="1.8"
        cy="-35.4"
        rx="3.7"
        ry="1.8"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="1.8"
        cy="-35.4"
        rx="2.7"
        ry="1.3"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M6.6,-31.4A3.1 1.6 0 0 1 12.8,-31.4L12.8,-13.3A3.1 1.6 0 0 1 6.6,-13.3Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M7.3,-15.2A2.4 1.2 0 0 1 12.1,-15.2L12.1,-13.3A2.4 1.2 0 0 1 7.3,-13.3Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M7.3,-15.2A2.4 1.2 0 0 0 12.1,-15.2"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="9.7"
        cy="-15.2"
        rx="2.4"
        ry="1.2"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="9.7"
        cy="-31.4"
        rx="3.7"
        ry="1.8"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="9.7"
        cy="-31.4"
        rx="2.7"
        ry="1.3"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M14.6,-27.5A3.1 1.6 0 0 1 20.8,-27.5L20.8,-9.3A3.1 1.6 0 0 1 14.6,-9.3Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g className="okonly">
        <clipPath id={`${id}-tt-fill-c`}>
          <path d="M15.3,-27.4L15.5,-27.8L16,-28.1L16.6,-28.3L17.3,-28.4L18.1,-28.4L18.8,-28.3L19.4,-28.1L19.9,-27.8L20.1,-27.4L20.1,-9.2L19.9,-8.8L19.4,-8.5L18.8,-8.3L18.1,-8.1L17.3,-8.1L16.6,-8.3L16,-8.5L15.5,-8.8L15.3,-9.2Z" />
        </clipPath>
        <g clipPath={`url(#${id}-tt-fill-c)`}>
          <g className="fx fx-tt-fill">
            <g className="acc">
              <path
                d="M15.3,-9.3A2.4 1.2 0 0 1 20.1,-9.3L20.1,10.7A2.4 1.2 0 0 1 15.3,10.7Z"
                fill="var(--hole)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M15.3,-9.3A2.4 1.2 0 0 0 20.1,-9.3"
                fill="none"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="17.7"
                cy="-9.3"
                rx="2.4"
                ry="1.2"
                fill="var(--hole)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
      </g>
      <g className="fail">
        <clipPath id={`${id}-tt-over-c`}>
          <path d="M15.3,-27.4L15.5,-27.8L16,-28.1L16.6,-28.3L17.3,-28.4L18.1,-28.4L18.8,-28.3L19.4,-28.1L19.9,-27.8L20.1,-27.4L20.1,-9.2L19.9,-8.8L19.4,-8.5L18.8,-8.3L18.1,-8.1L17.3,-8.1L16.6,-8.3L16,-8.5L15.5,-8.8L15.3,-9.2Z" />
        </clipPath>
        <g clipPath={`url(#${id}-tt-over-c)`}>
          <g className="fx fx-tt-over">
            <g className="acc">
              <path
                d="M15.3,-9.3A2.4 1.2 0 0 1 20.1,-9.3L20.1,10.7A2.4 1.2 0 0 1 15.3,10.7Z"
                fill="var(--hole)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M15.3,-9.3A2.4 1.2 0 0 0 20.1,-9.3"
                fill="none"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="17.7"
                cy="-9.3"
                rx="2.4"
                ry="1.2"
                fill="var(--hole)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
      </g>
      <ellipse
        cx="17.7"
        cy="-27.5"
        rx="3.7"
        ry="1.8"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="17.7"
        cy="-27.5"
        rx="2.7"
        ry="1.3"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M22.5,-23.5A3.1 1.6 0 0 1 28.7,-23.5L28.7,-5.4A3.1 1.6 0 0 1 22.5,-5.4Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M23.2,-14.7A2.4 1.2 0 0 1 28,-14.7L28,-5.4A2.4 1.2 0 0 1 23.2,-5.4Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M23.2,-14.7A2.4 1.2 0 0 0 28,-14.7"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="25.6"
        cy="-14.7"
        rx="2.4"
        ry="1.2"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="25.6"
        cy="-23.5"
        rx="3.7"
        ry="1.8"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="25.6"
        cy="-23.5"
        rx="2.7"
        ry="1.3"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g className="okonly">
        <g className="fx fx-tt-drop0">
          <g className="acc">
            <path d="M17.7,-29.6Q18.5,-28.3 17.7,-27.7Q16.8,-28.3 17.7,-29.6Z" fill="var(--line)" />
          </g>
        </g>
        <g className="fx fx-tt-drop1">
          <g className="acc">
            <path d="M17.7,-29.6Q18.5,-28.3 17.7,-27.7Q16.8,-28.3 17.7,-29.6Z" fill="var(--line)" />
          </g>
        </g>
        <g className="fx fx-tt-drop2">
          <g className="acc">
            <path d="M17.7,-29.6Q18.5,-28.3 17.7,-27.7Q16.8,-28.3 17.7,-29.6Z" fill="var(--line)" />
          </g>
        </g>
        <g className="fx fx-tt-pip">
          <path
            d="M16.5,-40A1.2 0.6 0 0 1 18.9,-40L18.1,-31.2A0.4 0.2 0 0 1 17.3,-31.2Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <ellipse
            cx="17.7"
            cy="-40"
            rx="1.2"
            ry="0.6"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M16.5,-51.2A1.2 0.6 0 0 1 18.9,-51.2L18.9,-40A1.2 0.6 0 0 1 16.5,-40Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <ellipse
            cx="17.7"
            cy="-51.2"
            rx="1.2"
            ry="0.6"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M15.9,-52A1.8 0.9 0 0 1 19.5,-52L19.5,-50.5A1.8 0.9 0 0 1 15.9,-50.5Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <ellipse
            cx="17.7"
            cy="-52"
            rx="1.8"
            ry="0.9"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M14.8,-57A2.9 1.4 0 0 1 20.6,-57L20.6,-51.7A2.9 1.4 0 0 1 14.8,-51.7Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M14.8,-57A2.9 3 0 0 1 20.6,-57A2.9 1.4 0 0 1 14.8,-57Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M14.8,-53.5A2.9 1.4 0 0 0 20.6,-53.5"
            fill="none"
            stroke="var(--detail)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </g>
      <g className="fail">
        <g className="fx fx-tt-drop0f">
          <g className="acc">
            <path d="M17.7,-29.6Q18.5,-28.3 17.7,-27.7Q16.8,-28.3 17.7,-29.6Z" fill="var(--line)" />
          </g>
        </g>
        <g className="fx fx-tt-drop1f">
          <g className="acc">
            <path d="M17.7,-29.6Q18.5,-28.3 17.7,-27.7Q16.8,-28.3 17.7,-29.6Z" fill="var(--line)" />
          </g>
        </g>
        <g className="fx fx-tt-drop2f">
          <g className="acc">
            <path d="M17.7,-29.6Q18.5,-28.3 17.7,-27.7Q16.8,-28.3 17.7,-29.6Z" fill="var(--line)" />
          </g>
        </g>
        <g className="fx fx-tt-pip2">
          <path
            d="M16.5,-40A1.2 0.6 0 0 1 18.9,-40L18.1,-31.2A0.4 0.2 0 0 1 17.3,-31.2Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <ellipse
            cx="17.7"
            cy="-40"
            rx="1.2"
            ry="0.6"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M16.5,-51.2A1.2 0.6 0 0 1 18.9,-51.2L18.9,-40A1.2 0.6 0 0 1 16.5,-40Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <ellipse
            cx="17.7"
            cy="-51.2"
            rx="1.2"
            ry="0.6"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M15.9,-52A1.8 0.9 0 0 1 19.5,-52L19.5,-50.5A1.8 0.9 0 0 1 15.9,-50.5Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <ellipse
            cx="17.7"
            cy="-52"
            rx="1.8"
            ry="0.9"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M14.8,-57A2.9 1.4 0 0 1 20.6,-57L20.6,-51.7A2.9 1.4 0 0 1 14.8,-51.7Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M14.8,-57A2.9 3 0 0 1 20.6,-57A2.9 1.4 0 0 1 14.8,-57Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M14.8,-53.5A2.9 1.4 0 0 0 20.6,-53.5"
            fill="none"
            stroke="var(--detail)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
        <g className="fx fx-tt-hit">
          <g className="acc">
            <path
              d="M21.1,-28.1L24.5,-27.5M19.9,-26.4L23.6,-22.4M17.6,-25.7L17.5,-22.8M15.4,-26.5L11.4,-22.7M14.2,-28.3L10.8,-27.8M14.7,-30.3L9.6,-32.9M16.6,-31.6L15.5,-34.4M19,-31.5L21.2,-36.2M20.8,-30.2L23.8,-31.6"
              fill="none"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-tt-run">
          <g className="acc">
            <path
              d="M17.7,-25.9L17.7,-18.4L17.7,-7.9"
              pathLength="1"
              strokeDasharray="1"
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
        d="M29.5,0.4Q29.5,-0.8 30.6,-1.3L33.8,-2.9Q34.8,-3.4 35.9,-2.9L36.1,-2.8Q37.1,-2.3 37.1,-1.1L37.1,20.9Q37.1,22.1 36.1,22.6L32.9,24.2Q31.8,24.8 30.8,24.2L30.6,24.1Q29.5,23.6 29.5,22.4Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M35.4,-1.4L33.6,-0.5Q31.8,0.4 30.1,-0.5L31.3,0.1"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </>
  );
}
