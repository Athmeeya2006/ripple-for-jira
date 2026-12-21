import React from 'react';
import Tabs, { Tab, TabList, TabPanel } from '@atlaskit/tabs';
import { PageHeader } from '../components/ui';
import RadarView from './RadarView';
import ReleasesView from './ReleasesView';
import { ActivityFeed } from './ActivityView';

export default function ProjectPage({ context }) {
  const projectKey = context.extension?.project?.key;
  return (
    <div className="r-page">
      <PageHeader
        title="Ripple"
        subtitle={`See who a slip in ${projectKey} hurts before it hurts them, and whether your next release is really ready.`}
      />
      <Tabs id="ripple-tabs">
        <TabList>
          <Tab>Radar</Tab>
          <Tab>Releases</Tab>
          <Tab>Slip log</Tab>
        </TabList>
        <TabPanel><div style={{ paddingTop: 24, width: '100%' }}><RadarView projectKey={projectKey} /></div></TabPanel>
        <TabPanel><div style={{ paddingTop: 24, width: '100%' }}><ReleasesView projectKey={projectKey} /></div></TabPanel>
        <TabPanel><div style={{ paddingTop: 24, width: '100%', maxWidth: 820 }}><ActivityFeed projectKey={projectKey} /></div></TabPanel>
      </Tabs>
    </div>
  );
}
